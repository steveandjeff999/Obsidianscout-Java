package com.obsidianscout.guest

import at.favre.lib.crypto.bcrypt.BCrypt
import com.obsidianscout.auth.ApiException
import com.obsidianscout.auth.ClusterCryptoUtils
import com.obsidianscout.auth.ClusterSecretService
import com.obsidianscout.auth.CryptoDispatcher
import com.obsidianscout.auth.ProgramAccess
import com.obsidianscout.auth.UserRole
import com.obsidianscout.auth.UserSession
import com.obsidianscout.config.ConfigService
import com.obsidianscout.config.FeatureFlags
import com.obsidianscout.config.JsonSupport
import com.obsidianscout.config.ScoutingConfig
import com.obsidianscout.db.GuestLinks
import com.obsidianscout.db.PitScoutingEntries
import com.obsidianscout.db.QualitativeScoutingEntries
import com.obsidianscout.db.ScoutingEntries
import com.obsidianscout.db.readTransaction
import com.obsidianscout.db.writeTransactionWithRetry
import com.obsidianscout.scouting.PitScoutingService
import com.obsidianscout.scouting.QualitativeScoutingService
import com.obsidianscout.scouting.ScoutingService
import io.ktor.http.HttpStatusCode
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import org.jetbrains.exposed.v1.core.ResultRow
import org.jetbrains.exposed.v1.core.SortOrder
import org.jetbrains.exposed.v1.core.and
import org.jetbrains.exposed.v1.core.eq
import org.jetbrains.exposed.v1.core.greater
import org.jetbrains.exposed.v1.core.isNull
import org.jetbrains.exposed.v1.core.plus
import org.jetbrains.exposed.v1.jdbc.insertAndGetId
import org.jetbrains.exposed.v1.jdbc.select
import org.jetbrains.exposed.v1.jdbc.selectAll
import org.jetbrains.exposed.v1.jdbc.update
import java.security.SecureRandom
import java.time.Instant
import java.time.temporal.ChronoUnit
import java.util.Base64
import java.util.UUID

@Serializable
data class CreateGuestLinkRequest(
    val title: String,
    val role: String = "SCOUT",
    val forms: List<String> = GuestForm.ALL,
    val pages: List<String> = emptyList(),
    /** Form name to the ids of fields to hide from guests on top of the ones they can never fill in. */
    val excludedFields: Map<String, List<String>> = emptyMap(),
    val pin: String? = null,
    val qrOnly: Boolean = false,
    val expiresInDays: Int = GuestLinkService.DEFAULT_DAYS,
    /** The admin looked at the fields guests get and says none asks for personal details. */
    val confirmedNoPersonalDetails: Boolean = false
)

/** Null leaves a setting as it is; an empty [pin] removes the PIN. */
@Serializable
data class UpdateGuestLinkRequest(
    val title: String? = null,
    val forms: List<String>? = null,
    val pages: List<String>? = null,
    val excludedFields: Map<String, List<String>>? = null,
    val pin: String? = null,
    val qrOnly: Boolean? = null,
    val expiresInDays: Int? = null,
    val confirmedNoPersonalDetails: Boolean = false
)

@Serializable
data class GuestLinkDto(
    val id: String,
    val token: String,
    val title: String,
    val role: String,
    val forms: List<String>,
    val pages: List<String>,
    val excludedFields: Map<String, List<String>>,
    val hasPin: Boolean,
    val qrOnly: Boolean,
    val createdBy: String,
    val createdAt: String,
    val expiresAt: String,
    val active: Boolean,
    val revoked: Boolean,
    val uploadCount: Int,
    val entryCount: Int,
    val lastUsedAt: String? = null
)

@Serializable
data class GuestLinkListDto(val links: List<GuestLinkDto>, val pages: List<String>, val maxDays: Int, val defaultDays: Int, val maxActive: Int)

@Serializable
data class GuestFieldPreview(val id: String, val label: String, val type: String, val options: List<String>, val available: Boolean)

@Serializable
data class GuestDeletedEntries(val deleted: Int)

/** What a guest is told about the link they opened. */
@Serializable
data class GuestInfoDto(
    val linkId: String,
    val title: String,
    val teamNumber: Int,
    val program: String,
    val role: String,
    val forms: List<String>,
    val pages: List<String>,
    val qrOnly: Boolean,
    val expiresAt: String
)

@Serializable
data class OpenGuestLinkRequest(val token: String, val pin: String? = null)

@Serializable
data class OpenGuestLinkResponse(val requiresPin: Boolean = false, val session: String? = null, val info: GuestInfoDto? = null)

object GuestLinkService {
    const val DEFAULT_DAYS = 7
    const val MAX_DAYS = 120
    const val MAX_ACTIVE = 20
    private const val SESSION_HOURS = 12L
    /** Lower than for passwords: wrong PINs are limited per link and address ([GuestLimits]). */
    private const val PIN_BCRYPT_COST = 10

    private val PIN_FORMAT = Regex("[0-9]{6,12}")
    private val ROLES = setOf(UserRole.SCOUT, UserRole.ANALYTICS, UserRole.CUSTOM)

    private val random = SecureRandom()

    const val GONE_CODE = "GUEST_LINK_GONE"
    const val SESSION_CODE = "GUEST_SESSION_ENDED"

    private fun gone() = ApiException(HttpStatusCode.Forbidden, "This guest link doesn't work anymore. Ask the team for a new one.", GONE_CODE)
    fun sessionEnded() = ApiException(HttpStatusCode.Unauthorized, "Open the guest link again to continue.", SESSION_CODE)
    private fun bad(message: String) = ApiException(HttpStatusCode.BadRequest, message)

    // ---- Opening a link and checking requests ------------------------------------------------------------------

    suspend fun open(token: String, pin: String?, ip: String): OpenGuestLinkResponse {
        if (!GuestLimits.mayOpen(ip)) throw ApiException(HttpStatusCode.TooManyRequests, "Too many tries. Wait a minute and try again.")
        val row = token.trim().takeIf { it.length in 20..64 }?.let { t -> readTransaction { GuestLinks.selectAll().where { GuestLinks.token eq t }.firstOrNull() } }
        if (row == null || !works(row)) throw gone()
        val linkId = row[GuestLinks.id].value.toString()
        val hash = row[GuestLinks.pinHash]
        if (hash != null) {
            // Nothing about the team before the PIN is right.
            if (pin.isNullOrBlank()) return OpenGuestLinkResponse(requiresPin = true)
            if (GuestLimits.pinLocked(linkId, ip)) throw ApiException(HttpStatusCode.TooManyRequests, "Too many wrong PINs. Try again in 15 minutes.")
            GuestLimits.pinTried(linkId, ip)
            val typed = pin.trim()
            val right = PIN_FORMAT.matches(typed) && withContext(CryptoDispatcher.dispatcher) {
                runCatching { BCrypt.verifyer().verify(typed.toCharArray(), hash).verified }.getOrDefault(false)
            }
            if (!right) throw ApiException(HttpStatusCode.Forbidden, "Wrong PIN.", "GUEST_WRONG_PIN")
            GuestLimits.pinCorrect(linkId, ip)
        }
        val context = context(row)
        runCatching { writeTransactionWithRetry { GuestLinks.update({ GuestLinks.id eq row[GuestLinks.id] }) { it[lastUsedAt] = Instant.now() } } }
        return OpenGuestLinkResponse(session = signSession(context), info = info(context))
    }

    /** The link behind a guest session, read from the database every time so revoking it works on the next request. */
    fun authenticate(session: String?): GuestContext {
        val parts = session?.split('.') ?: throw sessionEnded()
        if (parts.size != 4) throw sessionEnded()
        val (id, version, expires, signature) = parts
        val key = sessionKey() ?: throw sessionEnded()
        if (!ClusterCryptoUtils.verifyHmac("$id.$version.$expires", signature, key)) throw sessionEnded()
        if ((expires.toLongOrNull() ?: 0L) < Instant.now().epochSecond) throw sessionEnded()
        val row = find(id)
        if (row == null || !works(row)) throw gone()
        if (row[GuestLinks.credentialVersion].toString() != version) throw sessionEnded()
        return context(row)
    }

    private fun sessionKey(): String? =
        ClusterSecretService.getSessionSecret().takeIf { it.isNotBlank() }?.let { ClusterCryptoUtils.hmacSha256("obsidianscout/guest-session/v1", it) }

    private fun signSession(context: GuestContext): String {
        val key = sessionKey() ?: throw ApiException(HttpStatusCode.ServiceUnavailable, "Guest links aren't ready yet. Try again in a moment.")
        val expires = minOf(Instant.now().plus(SESSION_HOURS, ChronoUnit.HOURS), context.expiresAt).epochSecond
        val data = "${context.linkId}.${context.credentialVersion}.$expires"
        return "$data.${ClusterCryptoUtils.hmacSha256(data, key)}"
    }

    private fun find(id: String): ResultRow? {
        val uuid = runCatching { UUID.fromString(id) }.getOrNull() ?: return null
        return readTransaction { GuestLinks.selectAll().where { GuestLinks.id eq uuid }.firstOrNull() }
    }

    private fun works(row: ResultRow): Boolean {
        val team = row[GuestLinks.teamNumber]
        val program = row[GuestLinks.program]
        return row[GuestLinks.revokedAt] == null && row[GuestLinks.expiresAt].isAfter(Instant.now()) &&
            FeatureFlags.isOn(FeatureFlags.GUEST_LINKS, team, program) && ProgramAccess.isServed(team, program)
    }

    /**
     * The link a scanned guest QR code came from, for the member who scanned it. An expired or revoked link still
     * counts: a QR code is how entries left on a guest's device get in afterwards.
     */
    fun forScannedEntry(linkId: String, session: UserSession): GuestContext {
        val row = find(linkId)
        if (row == null || row[GuestLinks.teamNumber] != session.teamNumber || !row[GuestLinks.program].equals(session.program, ignoreCase = true)) {
            throw bad("This guest entry was made for another team, so it can't be saved here.")
        }
        if (!FeatureFlags.isOn(FeatureFlags.GUEST_LINKS, session.teamNumber, session.program)) throw bad("Guest links are turned off on this server.")
        return context(row)
    }

    private fun context(row: ResultRow): GuestContext {
        val role = runCatching { UserRole.valueOf(row[GuestLinks.role]) }.getOrNull()?.takeIf { it in ROLES } ?: UserRole.SCOUT
        val userId = row[GuestLinks.guestUserId].value
        return GuestContext(
            linkId = row[GuestLinks.id].value.toString(),
            teamNumber = row[GuestLinks.teamNumber],
            program = row[GuestLinks.program],
            title = row[GuestLinks.title],
            role = role,
            forms = forms(row).toSet(),
            pages = pages(row).toSet(),
            excludedFields = excluded(row).mapValues { it.value.toSet() },
            qrOnly = row[GuestLinks.qrOnly],
            guestUserId = userId.toString(),
            username = GuestAccounts.PREFIX + userId.toString().take(8),
            credentialVersion = row[GuestLinks.credentialVersion],
            expiresAt = row[GuestLinks.expiresAt]
        )
    }

    private fun forms(row: ResultRow) = row[GuestLinks.forms].split(',').filter { it in GuestForm.ALL }

    private fun pages(row: ResultRow): List<String> = when (row[GuestLinks.role]) {
        UserRole.ANALYTICS.name -> GuestPages.ALL
        UserRole.CUSTOM.name -> runCatching { JsonSupport.json.decodeFromString<List<String>>(row[GuestLinks.pagesJson]) }.getOrDefault(emptyList()).filter { it in GuestPages.ALL }
        else -> emptyList()
    }

    private fun excluded(row: ResultRow): Map<String, List<String>> =
        runCatching { JsonSupport.json.decodeFromString<Map<String, List<String>>>(row[GuestLinks.excludedFieldsJson]) }.getOrDefault(emptyMap())

    fun info(context: GuestContext) = GuestInfoDto(
        linkId = context.linkId,
        title = context.title,
        teamNumber = context.teamNumber,
        program = context.program,
        role = context.role.name,
        forms = GuestForm.ALL.filter { it in context.forms },
        pages = GuestPages.ALL.filter { it in context.pages },
        qrOnly = context.qrOnly,
        expiresAt = context.expiresAt.toString()
    )

    // ---- Uploads ---------------------------------------------------------------------------------------------------

    /** Refuses an upload the link may not make. Call once for each entry. */
    fun requireUpload(context: GuestContext, form: String) {
        if (context.qrOnly) throw ApiException(HttpStatusCode.Forbidden, "This guest link only makes QR codes. Show the code to a team member.", "GUEST_QR_ONLY")
        if (form !in context.forms) throw bad("This guest link doesn't include that form.")
        val total = find(context.linkId)?.get(GuestLinks.uploadCount) ?: throw gone()
        if (total >= GuestLimits.UPLOADS_TOTAL) throw ApiException(HttpStatusCode.Forbidden, "This guest link has reached its limit. Ask the team for a new one.", "GUEST_LINK_FULL")
        if (!GuestLimits.mayUpload(context.linkId)) throw ApiException(HttpStatusCode.TooManyRequests, "Too many entries from this guest link. They will be sent later.")
    }

    fun countUpload(context: GuestContext) {
        val uuid = UUID.fromString(context.linkId)
        runCatching {
            writeTransactionWithRetry {
                GuestLinks.update({ GuestLinks.id eq uuid }) {
                    it[uploadCount] = uploadCount + 1
                    it[lastUsedAt] = Instant.now()
                }
            }
        }
    }

    // ---- Managing links ----------------------------------------------------------------------------------------------

    fun requireEnabled(session: UserSession) {
        if (!FeatureFlags.isOn(FeatureFlags.GUEST_LINKS, session.teamNumber, session.program)) throw ApiException(HttpStatusCode.NotFound, "Not found")
    }

    private fun ownRow(session: UserSession, id: String): ResultRow =
        find(id)?.takeIf { it[GuestLinks.teamNumber] == session.teamNumber && it[GuestLinks.program] == session.program }
            ?: throw ApiException(HttpStatusCode.NotFound, "Guest link not found")

    fun list(session: UserSession): GuestLinkListDto {
        val rows = readTransaction {
            GuestLinks.selectAll().where { (GuestLinks.teamNumber eq session.teamNumber) and (GuestLinks.program eq session.program) }
                .orderBy(GuestLinks.createdAt, SortOrder.DESC).toList()
        }
        return GuestLinkListDto(rows.map { dto(it) }, GuestPages.ALL, MAX_DAYS, DEFAULT_DAYS, MAX_ACTIVE)
    }

    /** Call inside the transaction that makes one more link work. */
    private fun requireRoomForLink(session: UserSession, now: Instant) {
        val active = GuestLinks.selectAll().where {
            (GuestLinks.teamNumber eq session.teamNumber) and (GuestLinks.program eq session.program) and
                GuestLinks.revokedAt.isNull() and (GuestLinks.expiresAt greater now)
        }.count()
        if (active >= MAX_ACTIVE) throw bad("A team can have $MAX_ACTIVE working guest links. Turn one off first.")
    }

    suspend fun create(session: UserSession, request: CreateGuestLinkRequest): GuestLinkDto {
        requireConfirmed(request.confirmedNoPersonalDetails)
        val role = checkedRole(request.role)
        val formList = checkedForms(request.forms, role)
        val pageList = if (role == UserRole.CUSTOM) checkedPages(request.pages) else emptyList()
        val pinHash = request.pin?.trim()?.takeIf { it.isNotEmpty() }?.let { hashPin(it) }
        val title = checkedTitle(request.title)
        val expires = expiry(request.expiresInDays)
        val excludedJson = JsonSupport.json.encodeToString(checkedExcluded(request.excludedFields))
        val now = Instant.now()
        val id = writeTransactionWithRetry {
            requireRoomForLink(session, now)
            val account = GuestAccounts.create(session.teamNumber, session.program)
            GuestLinks.insertAndGetId {
                it[token] = newToken()
                it[teamNumber] = session.teamNumber
                it[program] = session.program
                it[GuestLinks.title] = title
                it[GuestLinks.role] = role.name
                it[forms] = formList.joinToString(",")
                it[pagesJson] = JsonSupport.json.encodeToString(pageList)
                it[excludedFieldsJson] = excludedJson
                it[GuestLinks.pinHash] = pinHash
                it[qrOnly] = request.qrOnly
                it[guestUserId] = account
                it[createdByUsername] = session.username
                it[createdAt] = now
                it[expiresAt] = expires
            }.value.toString()
        }
        return dto(ownRow(session, id))
    }

    suspend fun update(session: UserSession, id: String, request: UpdateGuestLinkRequest): GuestLinkDto {
        val row = ownRow(session, id)
        val role = checkedRole(row[GuestLinks.role])
        // Anything that shows guests more than the admin last looked at needs the same confirmation again.
        if (request.forms != null || request.excludedFields != null) requireConfirmed(request.confirmedNoPersonalDetails)
        val newForms = request.forms?.let { checkedForms(it, role) }
        val newPages = request.pages?.takeIf { role == UserRole.CUSTOM }?.let { checkedPages(it) }
        val newTitle = request.title?.let { checkedTitle(it) }
        val newExpiry = request.expiresInDays?.let { expiry(it) }
        val newExcluded = request.excludedFields?.let { JsonSupport.json.encodeToString(checkedExcluded(it)) }
        val pin = request.pin?.trim()
        val newHash = pin?.takeIf { it.isNotEmpty() }?.let { hashPin(it) }
        writeTransactionWithRetry {
            // Extending an expired link makes it work again, so it counts like a new one.
            val now = Instant.now()
            if (newExpiry != null && row[GuestLinks.revokedAt] == null && !row[GuestLinks.expiresAt].isAfter(now)) requireRoomForLink(session, now)
            GuestLinks.update({ GuestLinks.id eq row[GuestLinks.id] }) {
                newTitle?.let { v -> it[title] = v }
                newForms?.let { v -> it[forms] = v.joinToString(",") }
                newPages?.let { v -> it[pagesJson] = JsonSupport.json.encodeToString(v) }
                newExcluded?.let { v -> it[excludedFieldsJson] = v }
                newExpiry?.let { v -> it[expiresAt] = v }
                request.qrOnly?.let { v -> it[qrOnly] = v }
                if (pin != null) {
                    it[pinHash] = newHash
                    it[credentialVersion] = credentialVersion + 1
                }
            }
        }
        return dto(ownRow(session, id))
    }

    /** Turned off for good; its entries stay until [deleteEntries]. */
    fun revoke(session: UserSession, id: String): GuestLinkDto {
        val row = ownRow(session, id)
        writeTransactionWithRetry {
            GuestLinks.update({ (GuestLinks.id eq row[GuestLinks.id]) and GuestLinks.revokedAt.isNull() }) { it[revokedAt] = Instant.now() }
        }
        return dto(ownRow(session, id))
    }

    /** Through the scouting services, so apps, partner teams and the analytics hear about it like any other deletion. */
    fun deleteEntries(session: UserSession, id: String): GuestDeletedEntries {
        val userId = ownRow(session, id)[GuestLinks.guestUserId]
        val admin = session.copy(role = UserRole.ADMIN)
        val match = readTransaction { ScoutingEntries.select(ScoutingEntries.id).where { ScoutingEntries.submittedByUserId eq userId }.map { it[ScoutingEntries.id].value.toString() } }
        val pit = readTransaction { PitScoutingEntries.select(PitScoutingEntries.id).where { PitScoutingEntries.submittedByUserId eq userId }.map { it[PitScoutingEntries.id].value.toString() } }
        val qual = readTransaction { QualitativeScoutingEntries.select(QualitativeScoutingEntries.id).where { QualitativeScoutingEntries.submittedByUserId eq userId }.map { it[QualitativeScoutingEntries.id].value.toString() } }
        match.forEach { ScoutingService.deleteEntry(admin, it) }
        pit.forEach { PitScoutingService.deleteEntry(admin, it) }
        qual.forEach { QualitativeScoutingService.deleteEntry(admin, it) }
        return GuestDeletedEntries(match.size + pit.size + qual.size)
    }

    /** Every input field of the team's forms, and whether a guest could use it, for the admin to look over. */
    fun preview(session: UserSession): Map<String, List<GuestFieldPreview>> = GuestForm.ALL.associateWith { form ->
        configFor(form, session.teamNumber, session.program).fields.filter { GuestFields.isInput(it) }.map { f ->
            GuestFieldPreview(f.id, f.label, f.type, f.options.map { it.label }, GuestFields.canAnswer(f, emptySet()))
        }
    }

    fun configFor(form: String, team: Int, program: String): ScoutingConfig = when (form) {
        GuestForm.PIT -> ConfigService.getPitConfig(team, program)
        GuestForm.QUAL -> ConfigService.getQualitativeConfig(team, program)
        else -> ConfigService.getConfig(team, program)
    }

    private fun dto(row: ResultRow): GuestLinkDto {
        val userId = row[GuestLinks.guestUserId]
        val entries = readTransaction {
            ScoutingEntries.select(ScoutingEntries.id).where { ScoutingEntries.submittedByUserId eq userId }.count() +
                PitScoutingEntries.select(PitScoutingEntries.id).where { PitScoutingEntries.submittedByUserId eq userId }.count() +
                QualitativeScoutingEntries.select(QualitativeScoutingEntries.id).where { QualitativeScoutingEntries.submittedByUserId eq userId }.count()
        }
        return GuestLinkDto(
            id = row[GuestLinks.id].value.toString(),
            token = row[GuestLinks.token],
            title = row[GuestLinks.title],
            role = row[GuestLinks.role],
            forms = forms(row),
            pages = pages(row),
            excludedFields = excluded(row),
            hasPin = row[GuestLinks.pinHash] != null,
            qrOnly = row[GuestLinks.qrOnly],
            createdBy = row[GuestLinks.createdByUsername],
            createdAt = row[GuestLinks.createdAt].toString(),
            expiresAt = row[GuestLinks.expiresAt].toString(),
            active = works(row),
            revoked = row[GuestLinks.revokedAt] != null,
            uploadCount = row[GuestLinks.uploadCount],
            entryCount = entries.toInt(),
            lastUsedAt = row[GuestLinks.lastUsedAt]?.toString()
        )
    }

    private fun newToken(): String = ByteArray(32).also { random.nextBytes(it) }.let { Base64.getUrlEncoder().withoutPadding().encodeToString(it) }

    private suspend fun hashPin(pin: String): String {
        if (!PIN_FORMAT.matches(pin)) throw bad("The PIN must be 6 to 12 digits.")
        return withContext(CryptoDispatcher.dispatcher) { BCrypt.withDefaults().hashToString(PIN_BCRYPT_COST, pin.toCharArray()) }
    }

    private fun requireConfirmed(confirmed: Boolean) {
        if (!confirmed) throw bad("Check the fields guests will see and confirm that none asks for personal details.")
    }

    private fun checkedRole(role: String): UserRole =
        runCatching { UserRole.valueOf(role.trim().uppercase()) }.getOrNull()?.takeIf { it in ROLES } ?: throw bad("A guest link can be Scout, Analytics or Custom.")

    private fun checkedForms(forms: List<String>, role: UserRole): List<String> {
        val picked = GuestForm.ALL.filter { it in forms }
        if (picked.isEmpty() && role == UserRole.SCOUT) throw bad("Pick at least one form.")
        return picked
    }

    private fun checkedPages(pages: List<String>): List<String> =
        GuestPages.ALL.filter { it in pages }.ifEmpty { throw bad("Pick at least one page.") }

    private fun checkedTitle(title: String): String =
        title.trim().filter { !it.isISOControl() }.takeIf { it.length in 1..120 } ?: throw bad("The name must be 1 to 120 characters.")

    private fun checkedExcluded(fields: Map<String, List<String>>): Map<String, List<String>> =
        fields.filterKeys { it in GuestForm.ALL }.mapValues { (_, ids) -> ids.distinct().filter { it.length <= 128 }.take(500) }

    private fun expiry(days: Int): Instant {
        if (days !in 1..MAX_DAYS) throw bad("A guest link can work for 1 to $MAX_DAYS days.")
        return Instant.now().plus(days.toLong(), ChronoUnit.DAYS)
    }
}
