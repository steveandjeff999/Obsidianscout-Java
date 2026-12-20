package com.obsidianscout.db

import java.math.BigInteger
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.nio.ByteBuffer
import java.security.AlgorithmParameters
import java.security.KeyFactory
import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.SecureRandom
import java.security.Signature
import java.security.interfaces.ECPrivateKey
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import java.security.spec.ECParameterSpec
import java.security.spec.ECPoint
import java.security.spec.ECPrivateKeySpec
import java.security.spec.ECPublicKeySpec
import java.time.Duration
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.KeyAgreement
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/**
 * Sends Web Push messages (RFC 8030) with aes128gcm payload encryption (RFC 8291) and VAPID (RFC 8292),
 * using only the JDK's own crypto providers.
 *
 * This replaces nl.martijndwars:web-push for sending. That library insists on BouncyCastle for ECDH and
 * AES-GCM, and the Oracle JDK refuses those from a BouncyCastle copy merged into the fat jar (the merge
 * drops its signature), so every send failed with "Not an EC key: ECDH".
 */
object WebPushSender {
    private const val RECORD_SIZE = 4096
    private const val DEFAULT_TTL_SECONDS = 28 * 24 * 60 * 60

    private val random = SecureRandom()
    private val httpClient: HttpClient by lazy {
        HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(10)).build()
    }

    private val p256: ECParameterSpec by lazy {
        AlgorithmParameters.getInstance("EC").apply { init(ECGenParameterSpec("secp256r1")) }
            .getParameterSpec(ECParameterSpec::class.java)
    }

    /** VAPID application server keys, as configured: base64url raw public point and raw private scalar. */
    class Vapid(publicKey: String, privateKey: String, val subject: String) {
        val publicKeyBytes: ByteArray = decode(publicKey)
        val privateKey: ECPrivateKey = KeyFactory.getInstance("EC")
            .generatePrivate(ECPrivateKeySpec(BigInteger(1, decode(privateKey)), p256)) as ECPrivateKey
        val publicKeyText: String = encode(publicKeyBytes)

        init {
            // Catch a mismatched or malformed key pair once, with a clear message, instead of on every send.
            val pub = publicKeyFromPoint(publicKeyBytes)
            val probe = "vapid-check".toByteArray()
            val signer = Signature.getInstance("SHA256withECDSA").apply { initSign(this@Vapid.privateKey); update(probe) }
            val ok = Signature.getInstance("SHA256withECDSA").apply { initVerify(pub); update(probe) }.verify(signer.sign())
            require(ok) { "VAPID public and private keys do not match" }
        }
    }

    /** Sends one push and returns the push service's HTTP status code. */
    fun send(endpoint: String, p256dh: String, auth: String, payload: String, vapid: Vapid, ttlSeconds: Int = DEFAULT_TTL_SECONDS): Int {
        val body = encrypt(payload.toByteArray(Charsets.UTF_8), decode(p256dh), decode(auth))
        val request = HttpRequest.newBuilder(URI.create(endpoint))
            .timeout(Duration.ofSeconds(30))
            .header("TTL", ttlSeconds.toString())
            .header("Content-Type", "application/octet-stream")
            .header("Content-Encoding", "aes128gcm")
            .header("Authorization", "vapid t=${vapidJwt(endpoint, vapid)}, k=${vapid.publicKeyText}")
            .POST(HttpRequest.BodyPublishers.ofByteArray(body))
            .build()
        return httpClient.send(request, HttpResponse.BodyHandlers.discarding()).statusCode()
    }

    /** RFC 8291 aes128gcm body for one record. The salt and sender key pair are parameters only for tests. */
    internal fun encrypt(
        plaintext: ByteArray,
        userPublicKey: ByteArray,
        userAuth: ByteArray,
        salt: ByteArray = ByteArray(16).also { random.nextBytes(it) },
        senderKeys: KeyPair = newSenderKeys()
    ): ByteArray {
        require(userPublicKey.size == 65 && userPublicKey[0] == 4.toByte()) { "Subscription p256dh is not an uncompressed P-256 point" }
        require(userAuth.size == 16) { "Subscription auth secret must be 16 bytes" }
        require(plaintext.size + 1 + 16 <= RECORD_SIZE) { "Push payload is too large" }

        val senderPublic = pointOf(senderKeys.public as ECPublicKey)
        val sharedSecret = KeyAgreement.getInstance("ECDH").run {
            init(senderKeys.private)
            doPhase(publicKeyFromPoint(userPublicKey), true)
            generateSecret()
        }

        // RFC 8291 section 3.4: mix in the auth secret and both public keys, then derive the key and nonce.
        val prkKey = hmac(userAuth, sharedSecret)
        val ikm = hmac(prkKey, "WebPush: info".toByteArray() + 0 + userPublicKey + senderPublic + 1)
        val prk = hmac(salt, ikm)
        val cek = hmac(prk, "Content-Encoding: aes128gcm".toByteArray() + 0 + 1).copyOf(16)
        val nonce = hmac(prk, "Content-Encoding: nonce".toByteArray() + 0 + 1).copyOf(12)

        val ciphertext = Cipher.getInstance("AES/GCM/NoPadding").run {
            init(Cipher.ENCRYPT_MODE, SecretKeySpec(cek, "AES"), GCMParameterSpec(128, nonce))
            doFinal(plaintext + 2) // 0x02: padding delimiter for the last (only) record
        }

        // RFC 8188 header: salt, record size, key id length, key id (the sender's public key).
        return ByteBuffer.allocate(16 + 4 + 1 + senderPublic.size + ciphertext.size)
            .put(salt).putInt(RECORD_SIZE).put(senderPublic.size.toByte()).put(senderPublic).put(ciphertext)
            .array()
    }

    /** RFC 8292 VAPID token: an ES256 JWT for the push service's origin, valid for 12 hours. */
    internal fun vapidJwt(endpoint: String, vapid: Vapid, nowSeconds: Long = System.currentTimeMillis() / 1000): String {
        val uri = URI.create(endpoint)
        val audience = buildString {
            append(uri.scheme).append("://").append(uri.host)
            if (uri.port != -1) append(":").append(uri.port)
        }
        val header = encode("""{"typ":"JWT","alg":"ES256"}""".toByteArray())
        val claims = encode(
            """{"aud":${jsonString(audience)},"exp":${nowSeconds + 12 * 60 * 60},"sub":${jsonString(vapid.subject)}}""".toByteArray()
        )
        val signingInput = "$header.$claims"
        val signature = Signature.getInstance("SHA256withECDSAinP1363Format").run {
            initSign(vapid.privateKey)
            update(signingInput.toByteArray(Charsets.US_ASCII))
            sign()
        }
        return "$signingInput.${encode(signature)}"
    }

    internal fun newSenderKeys(): KeyPair =
        KeyPairGenerator.getInstance("EC").apply { initialize(ECGenParameterSpec("secp256r1"), random) }.generateKeyPair()

    internal fun publicKeyFromPoint(point: ByteArray): ECPublicKey {
        require(point.size == 65 && point[0] == 4.toByte()) { "Not an uncompressed P-256 point" }
        val x = BigInteger(1, point.copyOfRange(1, 33))
        val y = BigInteger(1, point.copyOfRange(33, 65))
        return KeyFactory.getInstance("EC").generatePublic(ECPublicKeySpec(ECPoint(x, y), p256)) as ECPublicKey
    }

    internal fun pointOf(key: ECPublicKey): ByteArray =
        byteArrayOf(4) + unsigned32(key.w.affineX) + unsigned32(key.w.affineY)

    private fun unsigned32(n: BigInteger): ByteArray {
        val raw = n.toByteArray()
        return when {
            raw.size == 32 -> raw
            raw.size > 32 -> raw.copyOfRange(raw.size - 32, raw.size)
            else -> ByteArray(32 - raw.size) + raw
        }
    }

    private fun hmac(key: ByteArray, data: ByteArray): ByteArray =
        Mac.getInstance("HmacSHA256").run { init(SecretKeySpec(key, "HmacSHA256")); doFinal(data) }

    private operator fun ByteArray.plus(b: Int): ByteArray = this + byteArrayOf(b.toByte())

    private fun jsonString(s: String): String =
        "\"" + s.replace("\\", "\\\\").replace("\"", "\\\"") + "\""

    private fun encode(bytes: ByteArray): String = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)

    /** Accepts base64url or standard base64, with or without padding (browsers and older clients differ). */
    internal fun decode(text: String): ByteArray =
        Base64.getUrlDecoder().decode(text.trim().replace('+', '-').replace('/', '_').trimEnd('='))
}
