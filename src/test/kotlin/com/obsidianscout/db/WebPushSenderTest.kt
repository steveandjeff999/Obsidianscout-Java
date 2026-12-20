package com.obsidianscout.db

import nl.martijndwars.webpush.Encoding
import nl.martijndwars.webpush.HttpEce
import org.bouncycastle.jce.provider.BouncyCastleProvider
import java.security.KeyFactory
import java.security.KeyPair
import java.security.Security
import java.security.Signature
import java.security.interfaces.ECPrivateKey
import java.security.interfaces.ECPublicKey
import java.security.spec.PKCS8EncodedKeySpec
import java.security.spec.X509EncodedKeySpec
import java.util.Base64
import kotlin.test.*

/**
 * Checks [WebPushSender] against nl.martijndwars:web-push, the library it replaces. Here BouncyCastle comes
 * from its own signed jar, so the library works and can serve as the reference.
 */
class WebPushSenderTest {
    private val b64 = Base64.getUrlEncoder().withoutPadding()

    @BeforeTest
    fun registerBouncyCastle() {
        if (Security.getProvider(BouncyCastleProvider.PROVIDER_NAME) == null) Security.addProvider(BouncyCastleProvider())
    }

    /** Re-creates a JDK EC key pair as BouncyCastle "ECDH" keys, the form the library works with. */
    private fun toBc(keys: KeyPair): KeyPair {
        val kf = KeyFactory.getInstance("ECDH", "BC")
        return KeyPair(
            kf.generatePublic(X509EncodedKeySpec(keys.public.encoded)),
            kf.generatePrivate(PKCS8EncodedKeySpec(keys.private.encoded))
        )
    }

    @Test
    fun encryptionMatchesTheWebPushLibraryByteForByte() {
        val user = WebPushSender.newSenderKeys()
        val sender = WebPushSender.newSenderKeys()
        val userPoint = WebPushSender.pointOf(user.public as ECPublicKey)
        val auth = ByteArray(16) { (it * 7).toByte() }
        val salt = ByteArray(16) { (it * 13 + 1).toByte() }
        val payload = """{"title":"Hi","body":"Test ✓"}""".toByteArray()

        val ours = WebPushSender.encrypt(payload, userPoint, auth, salt, sender)

        val bcSender = toBc(sender)
        val bcUser = toBc(user).public as org.bouncycastle.jce.interfaces.ECPublicKey
        val reference = HttpEce(mapOf("server-key-id" to bcSender), mapOf("server-key-id" to "P-256"))
            .encrypt(payload, salt, null, "server-key-id", bcUser, auth, Encoding.AES128GCM)

        assertContentEquals(reference, ours)
    }

    @Test
    fun vapidTokenIsAValidEs256JwtForTheEndpointOrigin() {
        val keys = WebPushSender.newSenderKeys()
        val d = (keys.private as ECPrivateKey).s.toByteArray().let { if (it.size > 32) it.copyOfRange(it.size - 32, it.size) else ByteArray(32 - it.size) + it }
        val vapid = WebPushSender.Vapid(b64.encodeToString(WebPushSender.pointOf(keys.public as ECPublicKey)), b64.encodeToString(d), "mailto:admin@example.invalid")

        val jwt = WebPushSender.vapidJwt("https://fcm.googleapis.com/fcm/send/abc", vapid, nowSeconds = 1_000)
        val (header, claims, signature) = jwt.split(".")
        val claimsJson = String(Base64.getUrlDecoder().decode(claims))
        assertEquals("""{"typ":"JWT","alg":"ES256"}""", String(Base64.getUrlDecoder().decode(header)))
        assertTrue(claimsJson.contains("\"aud\":\"https://fcm.googleapis.com\""), claimsJson)
        assertTrue(claimsJson.contains("\"exp\":44200"), claimsJson)
        assertTrue(
            Signature.getInstance("SHA256withECDSAinP1363Format").run {
                initVerify(keys.public)
                update("$header.$claims".toByteArray())
                verify(Base64.getUrlDecoder().decode(signature))
            }
        )
    }

    @Test
    fun mismatchedVapidKeysAreRejectedUpFront() {
        val a = WebPushSender.newSenderKeys()
        val b = WebPushSender.newSenderKeys()
        val d = (b.private as ECPrivateKey).s.toByteArray().let { if (it.size > 32) it.copyOfRange(it.size - 32, it.size) else ByteArray(32 - it.size) + it }
        assertFailsWith<IllegalArgumentException> {
            WebPushSender.Vapid(b64.encodeToString(WebPushSender.pointOf(a.public as ECPublicKey)), b64.encodeToString(d), "mailto:x@example.invalid")
        }
    }

    @Test
    fun acceptsStandardBase64Keys() {
        val raw = ByteArray(16) { (250 + it).toByte() }
        assertContentEquals(raw, WebPushSender.decode(Base64.getEncoder().encodeToString(raw)))
        assertContentEquals(raw, WebPushSender.decode(b64.encodeToString(raw)))
    }
}
