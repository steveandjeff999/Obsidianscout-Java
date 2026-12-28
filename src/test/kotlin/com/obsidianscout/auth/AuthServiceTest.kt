package com.obsidianscout.auth

import kotlinx.coroutines.runBlocking
import org.jetbrains.exposed.v1.core.*
import org.jetbrains.exposed.v1.jdbc.*
import com.obsidianscout.db.AppSettings
import com.obsidianscout.db.Users
import io.ktor.http.HttpStatusCode
import org.jetbrains.exposed.v1.jdbc.Database
import org.jetbrains.exposed.v1.jdbc.SchemaUtils
import org.jetbrains.exposed.v1.jdbc.transactions.transaction
import java.io.File
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNotNull
import kotlin.test.assertNull

class AuthServiceTest {

    private val testDbFile = File("build/test_auth_db_${System.currentTimeMillis()}.db")

    @BeforeTest
    fun setUp() {
        testDbFile.parentFile?.mkdirs()
        if (testDbFile.exists()) {
            testDbFile.delete()
        }
        Database.connect("jdbc:sqlite:${testDbFile.absolutePath}", driver = "org.sqlite.JDBC")
        transaction {
            SchemaUtils.create(Users, AppSettings, com.obsidianscout.db.AdminApprovalCodes)
        }
    }

    @AfterTest
    fun tearDown() {
        if (testDbFile.exists()) {
            testDbFile.delete()
        }
    }

    /** Joining a team that has an admin takes a code for the role. */
    private fun codeFor(team: Int, role: UserRole = UserRole.SCOUT): String =
        AdminApprovalService.create(UserSession("s", "site", 1, "FRC", UserRole.SUPERADMIN), AdminApprovalCodeRequest(team, "FRC", role)).code

    @Test
    fun theProfileCarriesAPictureLinkNotTheImage() = runBlocking<Unit> {
        val user = AuthService.register(username = "pictured", teamNumber = 1234, password = "Password123!")
        val uuid = java.util.UUID.fromString(user.id)
        val image = "data:image/png;base64," + "A".repeat(400_000)
        transaction { Users.update({ Users.id eq uuid }) { it[profilePicture] = image } }

        val profile = AuthService.getUserProfile(user.id)

        assertNotNull(profile)
        assertEquals("pictured", profile.username)
        assertEquals(com.obsidianscout.db.ChatService.avatarUrl(uuid, image), profile.profilePicture)
        assertEquals(true, profile.profilePicture!!.length < 100)
        assertEquals(profile.profilePicture, AuthService.avatarReference(user.copy(profilePicture = image)))
    }

    @Test
    fun aProfileWithoutAPictureHasNoLink() = runBlocking<Unit> {
        val user = AuthService.register(username = "plain", teamNumber = 1234, password = "Password123!")

        assertNull(AuthService.getUserProfile(user.id)?.profilePicture)
        assertNull(AuthService.getUserProfile("not-a-uuid"))
    }

    @Test
    fun aMigratedPictureThatIsAlreadyAPathStaysAsItIs() = runBlocking<Unit> {
        val user = AuthService.register(username = "legacy", teamNumber = 1234, password = "Password123!")
        val uuid = java.util.UUID.fromString(user.id)
        transaction { Users.update({ Users.id eq uuid }) { it[profilePicture] = "img/avatars/legacy.png" } }

        assertEquals("img/avatars/legacy.png", AuthService.getUserProfile(user.id)?.profilePicture)
    }

    @Test
    fun noAuthResponseEmbedsTheStoredImage() {
        val projectDir = System.getProperty("obsidianscout.projectDir")
        val routes = File(projectDir, "src/main/kotlin/com/obsidianscout/routes/AuthRoutes.kt").readText()

        // The single remaining use is /me, whose record comes from getUserProfile and already holds the link.
        assertEquals(1, Regex("profilePicture = user\\.profilePicture").findAll(routes).count())
        assertEquals(false, "call.respond(updated)" in routes)
    }

    @Test
    fun testCrossProgramAuthenticationIsolation() = runBlocking<Unit> {
        try {
            // Register an FRC user
            val frcUser = AuthService.register(
                username = "scout1",
                teamNumber = 1234,
                password = "Password123!",
                program = "FRC",
                role = UserRole.SCOUT
            )
            assertNotNull(frcUser)
            assertEquals("FRC", frcUser.program)

            // Attempt login with FTC program -> must fail and return null
            val ftcLoginAttempt = AuthService.login(
                username = "scout1",
                teamNumber = 1234,
                password = "Password123!",
                program = "FTC"
            )
            assertNull(ftcLoginAttempt, "Logging in with FTC program for an FRC user should fail when no FTC user exists")

            // Attempt login with FRC program -> must succeed
            val frcLoginAttempt = AuthService.login(
                username = "scout1",
                teamNumber = 1234,
                password = "Password123!",
                program = "FRC"
            )
            assertNotNull(frcLoginAttempt)
            assertEquals("scout1", frcLoginAttempt.username)
            assertEquals("FRC", frcLoginAttempt.program)

            // Register a distinct FTC user with the same username and team number
            val ftcUser = AuthService.register(
                username = "scout1",
                teamNumber = 1234,
                password = "DifferentPassword456!",
                program = "FTC",
                role = UserRole.SCOUT
            )
            assertNotNull(ftcUser)
            assertEquals("FTC", ftcUser.program)

            // Verify FTC login succeeds with FTC credentials
            val ftcLoginSuccess = AuthService.login(
                username = "scout1",
                teamNumber = 1234,
                password = "DifferentPassword456!",
                program = "FTC"
            )
            assertNotNull(ftcLoginSuccess)
            assertEquals("FTC", ftcLoginSuccess.program)

            // Verify FRC login succeeds with FRC credentials
            val frcLoginSuccess = AuthService.login(
                username = "scout1",
                teamNumber = 1234,
                password = "Password123!",
                program = "FRC"
            )
            assertNotNull(frcLoginSuccess)
            assertEquals("FRC", frcLoginSuccess.program)
        } catch (e: Throwable) {
            e.printStackTrace()
            throw e
        }
    }

    @Test
    fun testSelfServiceUsernameReset() = runBlocking<Unit> {
        val user = AuthService.register(
            username = "initial_scout",
            teamNumber = 5678,
            password = "Password123!",
            program = "FRC",
            role = UserRole.SCOUT
        )
        assertNotNull(user)

        val session = UserSession(
            userId = user.id,
            username = user.username,
            teamNumber = user.teamNumber,
            program = user.program,
            role = user.role
        )

        val updated = AuthService.updateUser(
            callerSession = session,
            targetUserId = user.id,
            newUsername = "renamed_scout",
            newPassword = null,
            newRole = null
        )

        assertEquals("renamed_scout", updated.username)

        val fetched = AuthService.getUserById(user.id)
        assertNotNull(fetched)
        assertEquals("renamed_scout", fetched.username)
    }

    @Test
    fun testSelfServicePasswordReset() = runBlocking<Unit> {
        val user = AuthService.register(
            username = "pw_scout",
            teamNumber = 4321,
            password = "OldPassword123!",
            program = "FRC",
            role = UserRole.SCOUT
        )
        assertNotNull(user)

        val session = UserSession(
            userId = user.id,
            username = user.username,
            teamNumber = user.teamNumber,
            program = user.program,
            role = user.role
        )

        // Update password
        AuthService.updateUser(
            callerSession = session,
            targetUserId = user.id,
            newUsername = null,
            newPassword = "NewPassword456!",
            newRole = null
        )

        // Login with old password must fail
        val oldLogin = AuthService.login("pw_scout", 4321, "OldPassword123!", "FRC")
        assertNull(oldLogin)

        // Login with new password must succeed
        val newLogin = AuthService.login("pw_scout", 4321, "NewPassword456!", "FRC")
        assertNotNull(newLogin)
        assertEquals("pw_scout", newLogin.username)

        // Blank password throws BadRequest
        val blankEx = assertFailsWith<ApiException> {
            AuthService.updateUser(
                callerSession = session,
                targetUserId = user.id,
                newUsername = null,
                newPassword = "   ",
                newRole = null
            )
        }
        assertEquals(HttpStatusCode.BadRequest, blankEx.status)
    }

    @Test
    fun testSelfServiceUsernameDuplicateConflict() = runBlocking<Unit> {
        val user1 = AuthService.register(
            username = "user_one",
            teamNumber = 9999,
            password = "Password123!",
            program = "FRC",
            role = UserRole.SCOUT
        )
        val user2 = AuthService.register(
            username = "user_two",
            teamNumber = 9999,
            password = "Password123!",
            program = "FRC",
            role = UserRole.SCOUT
        )

        val session2 = UserSession(
            userId = user2.id,
            username = user2.username,
            teamNumber = user2.teamNumber,
            program = user2.program,
            role = user2.role
        )

        val ex = assertFailsWith<ApiException> {
            AuthService.updateUser(
                callerSession = session2,
                targetUserId = user2.id,
                newUsername = "user_one",
                newPassword = null,
                newRole = null
            )
        }
        assertEquals(HttpStatusCode.Conflict, ex.status)
    }

    @Test
    fun testSelfServiceUsernameValidation() = runBlocking<Unit> {
        val user = AuthService.register(
            username = "valid_user",
            teamNumber = 1111,
            password = "Password123!",
            program = "FRC",
            role = UserRole.SCOUT
        )

        val session = UserSession(
            userId = user.id,
            username = user.username,
            teamNumber = user.teamNumber,
            program = user.program,
            role = user.role
        )

        val blankEx = assertFailsWith<ApiException> {
            AuthService.updateUser(
                callerSession = session,
                targetUserId = user.id,
                newUsername = "   ",
                newPassword = null,
                newRole = null
            )
        }
        assertEquals(HttpStatusCode.BadRequest, blankEx.status)

        val deletedEx = assertFailsWith<ApiException> {
            AuthService.updateUser(
                callerSession = session,
                targetUserId = user.id,
                newUsername = "Deleted User",
                newPassword = null,
                newRole = null
            )
        }
        assertEquals(HttpStatusCode.BadRequest, deletedEx.status)
    }

    @Test
    fun testAdminCannotChangeOtherUserUsername() = runBlocking<Unit> {
        val admin = AuthService.register(
            username = "team_admin",
            teamNumber = 2222,
            password = "Password123!",
            program = "FRC",
            role = UserRole.ADMIN
        )
        val scout = AuthService.register(
            username = "team_scout",
            teamNumber = 2222,
            password = "Password123!",
            program = "FRC",
            role = UserRole.SCOUT,
            adminApprovalCode = codeFor(2222)
        )

        val adminSession = UserSession(
            userId = admin.id,
            username = admin.username,
            teamNumber = admin.teamNumber,
            program = admin.program,
            role = admin.role
        )

        val ex = assertFailsWith<ApiException> {
            AuthService.updateUser(
                callerSession = adminSession,
                targetUserId = scout.id,
                newUsername = "scout_renamed_by_admin",
                newPassword = null,
                newRole = null
            )
        }
        assertEquals(HttpStatusCode.Forbidden, ex.status)
    }

    @Test
    fun testTeamRegistrationLockBlocksSelfRegistration() = runBlocking<Unit> {
        // 1. Initial admin registers on new team (allowed)
        val admin = AuthService.register(
            username = "admin5555",
            teamNumber = 5555,
            password = "Password123!",
            program = "FRC",
            role = UserRole.ADMIN
        )
        assertNotNull(admin)

        // 2. Admin locks registration for team 5555
        val settings = com.obsidianscout.integrations.SettingsService.getSettings(5555, "FRC")
        com.obsidianscout.integrations.SettingsService.updateSettings(5555, settings.copy(registrationLocked = true))

        // 3. Self-registration attempt on team 5555 should fail with Forbidden
        val ex = assertFailsWith<ApiException> {
            AuthService.register(
                username = "new_scout",
                teamNumber = 5555,
                password = "Password123!",
                program = "FRC",
                role = UserRole.SCOUT
            )
        }
        assertEquals(HttpStatusCode.Forbidden, ex.status)
        assertEquals("Registration is locked for this team. Please contact a team administrator to create an account.", ex.message)

        // 4. Admin can still create user on team 5555 via createUser
        val adminSession = UserSession(
            userId = admin.id,
            username = admin.username,
            teamNumber = admin.teamNumber,
            program = admin.program,
            role = admin.role
        )
        val adminCreatedUser = AuthService.createUser(
            callerSession = adminSession,
            username = "admin_added_scout",
            teamNumber = 5555,
            password = "Password123!",
            program = "FRC",
            role = UserRole.SCOUT
        )
        assertNotNull(adminCreatedUser)
        assertEquals("admin_added_scout", adminCreatedUser.username)

        // 5. Admin unlocks registration
        com.obsidianscout.integrations.SettingsService.updateSettings(5555, settings.copy(registrationLocked = false))

        // 6. Self-registration now succeeds
        val unlockedScout = AuthService.register(
            username = "unlocked_scout",
            teamNumber = 5555,
            password = "Password123!",
            program = "FRC",
            role = UserRole.SCOUT,
            adminApprovalCode = codeFor(5555)
        )
        assertNotNull(unlockedScout)
        assertEquals("unlocked_scout", unlockedScout.username)
    }

    @Test
    fun testUserCreationPermissionsForAdminAndSuperadmin() = runBlocking<Unit> {
        val admin = AuthService.register(
            username = "team_admin",
            teamNumber = 254,
            password = "Password123!",
            program = "FRC",
            role = UserRole.ADMIN
        )
        val adminSession = UserSession(
            userId = admin.id,
            username = admin.username,
            teamNumber = admin.teamNumber,
            program = admin.program,
            role = admin.role
        )

        val superadminSession = UserSession(
            userId = "superadmin-id",
            username = "site_superadmin",
            teamNumber = 0,
            program = "FRC",
            role = UserRole.SUPERADMIN
        )

        // 1. Normal admin creating user on own team and program -> SUCESS
        val adminCreated = AuthService.createUser(
            callerSession = adminSession,
            username = "scout_same_team",
            teamNumber = 254,
            password = "Password123!",
            program = "FRC",
            role = UserRole.SCOUT
        )
        assertNotNull(adminCreated)
        assertEquals(254, adminCreated.teamNumber)
        assertEquals("FRC", adminCreated.program)

        // 2. Normal admin attempting to change team number -> FORBIDDEN
        val diffTeamEx = assertFailsWith<ApiException> {
            AuthService.createUser(
                callerSession = adminSession,
                username = "scout_other_team",
                teamNumber = 971,
                password = "Password123!",
                program = "FRC",
                role = UserRole.SCOUT
            )
        }
        assertEquals(HttpStatusCode.Forbidden, diffTeamEx.status)

        // 3. Normal admin attempting to change program -> FORBIDDEN
        val diffProgEx = assertFailsWith<ApiException> {
            AuthService.createUser(
                callerSession = adminSession,
                username = "scout_ftc_team",
                teamNumber = 254,
                password = "Password123!",
                program = "FTC",
                role = UserRole.SCOUT
            )
        }
        assertEquals(HttpStatusCode.Forbidden, diffProgEx.status)

        // 4. Superadmin can create user on any team and any program (e.g. team 971, FTC)
        val superCreatedFtc = AuthService.createUser(
            callerSession = superadminSession,
            username = "ftc_scout_971",
            teamNumber = 971,
            password = "Password123!",
            program = "FTC",
            role = UserRole.SCOUT
        )
        assertNotNull(superCreatedFtc)
        assertEquals(971, superCreatedFtc.teamNumber)
        assertEquals("FTC", superCreatedFtc.program)

        // 5. Superadmin can create user on any team in FRC
        val superCreatedFrc = AuthService.createUser(
            callerSession = superadminSession,
            username = "frc_scout_1678",
            teamNumber = 1678,
            password = "Password123!",
            program = "FRC",
            role = UserRole.ANALYTICS
        )
        assertNotNull(superCreatedFrc)
        assertEquals(1678, superCreatedFrc.teamNumber)
        assertEquals("FRC", superCreatedFrc.program)
    }

    @Test
    fun testRegisterPasswordTooShort() = runBlocking<Unit> {
        val ex = assertFailsWith<ApiException> {
            AuthService.register(
                username = "short_pw_user",
                teamNumber = 1111,
                password = "1234567",
                program = "FRC",
                role = UserRole.SCOUT
            )
        }
        assertEquals(HttpStatusCode.BadRequest, ex.status)
        assertEquals("Password must be at least 8 characters long", ex.message)
    }

    @Test
    fun testSelfRegisterAllowsAllRolesByDefault() = runBlocking<Unit> {
        AuthService.register(username = "founder", teamNumber = 3333, password = "Password123!", program = "FRC", role = UserRole.ADMIN)
        assertEquals(
            listOf("ADMIN", "ANALYTICS", "SCOUT"),
            com.obsidianscout.integrations.SettingsService.getSettings(3333, "FRC").selfRegisterRoles
        )

        // With no admin changes, every self-registration role stays available on an existing team.
        for (role in listOf(UserRole.ADMIN, UserRole.ANALYTICS, UserRole.SCOUT)) {
            val user = AuthService.register(
                username = "newcomer_${role.name.lowercase()}",
                teamNumber = 3333,
                password = "Password123!",
                program = "FRC",
                role = role,
                adminApprovalCode = codeFor(3333, role)
            )
            assertEquals(role, user.role)
        }
    }

    @Test
    fun testJoiningATeamWithAnAdminNeedsAnApprovalCode() = runBlocking<Unit> {
        suspend fun join(name: String, code: String?, team: Int = 3335) =
            AuthService.register(name, team, "Password123!", "FRC", UserRole.ADMIN, adminApprovalCode = code)

        suspend fun refused(name: String, code: String?, team: Int = 3335) {
            val error = assertFailsWith<ApiException> { join(name, code, team) }
            assertEquals(HttpStatusCode.BadRequest, error.status)
            assertEquals(AdminApprovalService.ERROR_CODE, error.errorCode)
        }

        // The first admin needs no code, even when a scout signed up before them.
        AuthService.register("early", 3335, "Password123!", "FRC", UserRole.SCOUT)
        val first = join("first", null)
        val session = UserSession(first.id, "first", 3335, "FRC", UserRole.ADMIN)
        refused("stranger", null)
        refused("stranger", " ")
        refused("stranger", "ABCD-EFGH-JKMN")
        for (role in listOf(UserRole.SCOUT, UserRole.ANALYTICS)) {
            val error = assertFailsWith<ApiException> { AuthService.register("stranger", 3335, "Password123!", "FRC", role) }
            assertEquals(AdminApprovalService.ERROR_CODE, error.errorCode)
            assertEquals(true, "/users" in error.message)
        }

        // A code is only good for its own role.
        val scoutCode = AdminApprovalService.create(session, AdminApprovalCodeRequest()).code
        refused("climber", scoutCode)
        assertEquals(UserRole.SCOUT, AuthService.register("climber", 3335, "Password123!", "FRC", UserRole.SCOUT, adminApprovalCode = scoutCode).role)

        // An admin's code is for their own team, whatever they ask for.
        val made = AdminApprovalService.create(session, AdminApprovalCodeRequest(teamNumber = 3336, role = UserRole.ADMIN))
        assertEquals(3335, made.teamNumber)
        join("other_founder", null, 3336)
        refused("wrong_team", made.code, 3336)

        // A sign-up that fails leaves the code usable. It then works once, however it is typed.
        assertEquals(HttpStatusCode.Conflict, assertFailsWith<ApiException> { join("first", made.code) }.status)
        assertEquals(UserRole.ADMIN, join("second", made.code.lowercase().replace("-", " ")).role)
        refused("third", made.code)

        val old = AdminApprovalService.create(session, AdminApprovalCodeRequest(role = UserRole.ADMIN), java.time.Instant.now().minus(AdminApprovalService.VALID_FOR))
        refused("late", old.code)

        // Superadmins can make one for any team; scouts can't make any.
        val site = UserSession("s", "site", 1, "FRC", UserRole.SUPERADMIN)
        join("by_site", AdminApprovalService.create(site, AdminApprovalCodeRequest(3336, "FRC", UserRole.ADMIN)).code, 3336)
        assertEquals(HttpStatusCode.Forbidden, assertFailsWith<ApiException> {
            AdminApprovalService.create(session.copy(role = UserRole.SCOUT), AdminApprovalCodeRequest())
        }.status)

        // A code can't get around the team's own registration settings, so none is made.
        val settings = com.obsidianscout.integrations.SettingsService.getSettings(3335, "FRC")
        com.obsidianscout.integrations.SettingsService.updateSettings(3335, settings.copy(registrationLocked = true))
        assertEquals(HttpStatusCode.Conflict, assertFailsWith<ApiException> {
            AdminApprovalService.create(session, AdminApprovalCodeRequest())
        }.status)
    }

    @Test
    fun testSelfRegisterRespectsTeamAllowedRoles() = runBlocking<Unit> {
        AuthService.register(username = "founder", teamNumber = 3334, password = "Password123!", program = "FRC", role = UserRole.ADMIN)
        val settings = com.obsidianscout.integrations.SettingsService.getSettings(3334, "FRC")
        com.obsidianscout.integrations.SettingsService.updateSettings(3334, settings.copy(selfRegisterRoles = listOf("scout", "SCOUT", "bogus")))
        assertEquals(listOf("SCOUT"), com.obsidianscout.integrations.SettingsService.getSettings(3334, "FRC").selfRegisterRoles)

        for (role in listOf(UserRole.ADMIN, UserRole.ANALYTICS)) {
            val ex = assertFailsWith<ApiException> {
                AuthService.register(username = "blocked_${role.name.lowercase()}", teamNumber = 3334, password = "Password123!", program = "FRC", role = role)
            }
            assertEquals(HttpStatusCode.Forbidden, ex.status)
        }
        val scout = AuthService.register(username = "allowed_scout", teamNumber = 3334, password = "Password123!", program = "FRC", role = UserRole.SCOUT, adminApprovalCode = codeFor(3334))
        assertEquals(UserRole.SCOUT, scout.role)

        // Unchecking every role blocks self-registration entirely.
        val current = com.obsidianscout.integrations.SettingsService.getSettings(3334, "FRC")
        com.obsidianscout.integrations.SettingsService.updateSettings(3334, current.copy(selfRegisterRoles = emptyList()))
        val ex = assertFailsWith<ApiException> {
            AuthService.register(username = "late_scout", teamNumber = 3334, password = "Password123!", program = "FRC", role = UserRole.SCOUT)
        }
        assertEquals(HttpStatusCode.Forbidden, ex.status)
    }

    @Test
    fun testUsernamesWithPathOrMarkupCharactersAreRejected() = runBlocking<Unit> {
        for (bad in listOf("../5455/alice", "a/b", "a\\b", "<img>", "x\u0000y", "..")) {
            val ex = assertFailsWith<ApiException>("username '$bad' should be rejected") {
                AuthService.register(
                    username = bad,
                    teamNumber = 4444,
                    password = "Password123!",
                    program = "FRC",
                    role = UserRole.SCOUT
                )
            }
            assertEquals(HttpStatusCode.BadRequest, ex.status)
        }
        // Spaces and ordinary punctuation remain valid.
        val ok = AuthService.register(
            username = "Seth Herod-2",
            teamNumber = 4444,
            password = "Password123!",
            program = "FRC",
            role = UserRole.SCOUT
        )
        assertEquals("Seth Herod-2", ok.username)
    }

    @Test
    fun testSeedSuperAdminNeverOverwritesExistingAccount() = runBlocking<Unit> {
        val seed = com.obsidianscout.config.SeedConfig(adminUsername = "superadmin", adminTeamNumber = 0, adminPassword = "OperatorChosen1!")
        AuthService.ensureSeedSuperAdmin(seed)
        assertNotNull(AuthService.login("superadmin", 0, "OperatorChosen1!"))

        // A later boot with a different configured password must not reset the account.
        AuthService.ensureSeedSuperAdmin(seed.copy(adminPassword = "change-me"))
        assertNotNull(AuthService.login("superadmin", 0, "OperatorChosen1!"))
        assertNull(AuthService.login("superadmin", 0, "change-me"))
    }

    @Test
    fun testSeedSuperAdminUsesTheSeedPasswordExactly() = runBlocking<Unit> {
        val seed = com.obsidianscout.config.SeedConfig(adminUsername = "seeded_superadmin", adminTeamNumber = 0, adminPassword = "changeme")
        AuthService.ensureSeedSuperAdmin(seed, savePassword = { error("A configured password must not be replaced") })
        assertNotNull(AuthService.login("seeded_superadmin", 0, "changeme"))
    }

    @Test
    fun testBlankSeedPasswordIsGeneratedAndSaved() = runBlocking<Unit> {
        val saved = mutableListOf<String>()
        val seed = com.obsidianscout.config.SeedConfig(adminUsername = "fresh_superadmin", adminTeamNumber = 0, adminPassword = "")
        AuthService.ensureSeedSuperAdmin(seed, savePassword = { saved.add(it) })
        assertEquals(true, saved.single().length >= 20)
        assertNotNull(AuthService.login("fresh_superadmin", 0, saved.single()))
        // The account exists now, so later boots neither generate nor save another one.
        AuthService.ensureSeedSuperAdmin(seed, savePassword = { saved.add(it) })
        assertEquals(1, saved.size)
    }

    @Test
    fun testBcryptCostAndDispatcherVerification() = runBlocking<Unit> {
        assertEquals(11, AuthService.BCRYPT_COST)

        val rawPassword = "TestPassword123!"
        val hash = AuthService.hashPassword(rawPassword)
        // Cost 11 bcrypt hash begins with $2a$11$ or $2b$11$
        assertEquals(true, hash.startsWith("$2a$11$") || hash.startsWith("$2b$11$"))

        // Correct password verifies through CryptoDispatcher
        assertEquals(true, AuthService.verifyPassword(rawPassword, hash))

        // Incorrect password fails
        assertEquals(false, AuthService.verifyPassword("WrongPassword!", hash))

        // Backwards compatibility: verify a legacy cost 12 hash
        val legacyCost12Hash = at.favre.lib.crypto.bcrypt.BCrypt.withDefaults().hashToString(12, rawPassword.toCharArray())
        assertEquals(true, legacyCost12Hash.startsWith("$2a$12$") || legacyCost12Hash.startsWith("$2b$12$"))
        assertEquals(true, AuthService.verifyPassword(rawPassword, legacyCost12Hash))

        // Over-long password fails safely
        val overLongPassword = "a".repeat(200)
        assertEquals(false, AuthService.verifyPassword(overLongPassword, hash))
    }

    @Test
    fun testCryptoDispatcherDynamicScaling() {
        // Small machines: reserve 1 core, floor at 1
        assertEquals(1, CryptoDispatcher.computeParallelism(availableProcessors = 1, envOverride = null))
        assertEquals(1, CryptoDispatcher.computeParallelism(availableProcessors = 2, envOverride = null))
        assertEquals(2, CryptoDispatcher.computeParallelism(availableProcessors = 3, envOverride = null))
        assertEquals(3, CryptoDispatcher.computeParallelism(availableProcessors = 4, envOverride = null))

        // High-end servers: reserve ~25% (min 2) for Netty/IO and let crypto scale with the remaining cores
        assertEquals(6, CryptoDispatcher.computeParallelism(availableProcessors = 8, envOverride = null))
        assertEquals(9, CryptoDispatcher.computeParallelism(availableProcessors = 12, envOverride = null))
        assertEquals(12, CryptoDispatcher.computeParallelism(availableProcessors = 16, envOverride = null))
        assertEquals(24, CryptoDispatcher.computeParallelism(availableProcessors = 32, envOverride = null))
        assertEquals(48, CryptoDispatcher.computeParallelism(availableProcessors = 64, envOverride = null))

        // Environment variable override
        assertEquals(8, CryptoDispatcher.computeParallelism(availableProcessors = 2, envOverride = "8"))
        // Invalid environment variable falls back to dynamic calculation
        assertEquals(1, CryptoDispatcher.computeParallelism(availableProcessors = 2, envOverride = "not-a-number"))
        assertEquals(1, CryptoDispatcher.computeParallelism(availableProcessors = 2, envOverride = "-4"))
    }

    @Test
    fun testAnotherSpellingOfTheProgramIsTheSameTeam() = runBlocking<Unit> {
        AuthService.register("founder", 3340, "Password123!", "FRC", UserRole.ADMIN)
        for (spelling in listOf("frc", " Frc ")) {
            val error = assertFailsWith<ApiException> { AuthService.register("intruder", 3340, "Password123!", spelling, UserRole.ADMIN) }
            assertEquals(AdminApprovalService.ERROR_CODE, error.errorCode)
        }
        for (unknown in listOf("", "FRC2", "VEX")) {
            assertEquals(HttpStatusCode.BadRequest, assertFailsWith<ApiException> {
                AuthService.register("intruder", 3340, "Password123!", unknown, UserRole.ADMIN)
            }.status)
        }
        assertEquals("FTC", AuthService.register("ftc_founder", 3340, "Password123!", "ftc", UserRole.ADMIN).program)

        // An account stored with another spelling before this was checked can't make codes for the real team.
        val old = UserSession("s", "intruder", 3340, "frc", UserRole.ADMIN)
        assertEquals(HttpStatusCode.Forbidden, assertFailsWith<ApiException> {
            AdminApprovalService.create(old, AdminApprovalCodeRequest(role = UserRole.ADMIN))
        }.status)
        assertEquals(HttpStatusCode.Forbidden, assertFailsWith<ApiException> {
            AuthService.createUser(old, "helper", 3340, "Password123!", role = UserRole.ADMIN)
        }.status)
    }
}
