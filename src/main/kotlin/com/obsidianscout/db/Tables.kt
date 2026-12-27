package com.obsidianscout.db

import org.jetbrains.exposed.v1.core.*
import org.jetbrains.exposed.v1.jdbc.*
import org.jetbrains.exposed.v1.core.dao.id.java.UUIDTable
import org.jetbrains.exposed.v1.core.Table
import org.jetbrains.exposed.v1.core.java.javaUUID
import org.jetbrains.exposed.v1.javatime.timestamp

object Users : UUIDTable("users") {
    val username = varchar("username", 64)
    val teamNumber = integer("team_number")
    val program = varchar("program", 8).default("FRC")
    val passwordHash = varchar("password_hash", 255)
    val role = varchar("role", 16)
    val createdAt = timestamp("created_at")
    val email = varchar("email", 255).nullable()
    val profilePicture = text("profile_picture").nullable()
    val notificationPreference = varchar("notification_preference", 16).default("all")
    val tourProgress = text("tour_progress").nullable()
    val nodeAlertsEnabled = bool("node_alerts_enabled").default(false)
    val bugReportPreference = varchar("bug_report_preference", 16).default("ask")
    val localAiEnabled = bool("local_ai_enabled").default(false)
    val nonScoutingToolsEnabled = bool("non_scouting_tools_enabled").default(false)
    val lastLogin = timestamp("last_login").nullable()

    init {
        uniqueIndex("ux_users_username_team_program", username, teamNumber, program)
    }
}

object ScoutingConfigs : UUIDTable("scouting_configs") {
    val teamNumber = integer("team_number").default(0)
    val program = varchar("program", 8).default("FRC")
    val configJson = text("config_json")
    val updatedAt = timestamp("updated_at")

    init {
        uniqueIndex("ux_scouting_configs_team_program", teamNumber, program)
    }
}

object PitScoutingConfigs : UUIDTable("pit_scouting_configs") {
    val teamNumber = integer("team_number").default(0)
    val program = varchar("program", 8).default("FRC")
    val configJson = text("config_json")
    val updatedAt = timestamp("updated_at")

    init {
        uniqueIndex("ux_pit_scouting_configs_team_program", teamNumber, program)
    }
}

object QualitativeScoutingConfigs : UUIDTable("qualitative_scouting_configs") {
    val teamNumber = integer("team_number").default(0)
    val program = varchar("program", 8).default("FRC")
    val configJson = text("config_json")
    val updatedAt = timestamp("updated_at")

    init {
        uniqueIndex("ux_qualitative_scouting_configs_team_program", teamNumber, program)
    }
}

object ConfigRevisions : UUIDTable("config_revisions") {
    val teamNumber = integer("team_number").default(0)
    val program = varchar("program", 8).default("FRC")
    val configKind = varchar("config_kind", 16).default("game")
    val version = integer("version").default(1)
    val title = varchar("title", 128).default("ObsidianScout")
    val configJson = text("config_json")
    val changeSummary = text("change_summary").default("")
    val savedByUsername = varchar("saved_by_username", 64).default("")
    val createdAt = timestamp("created_at")

    init {
        index("ix_config_revisions_team_prog_kind", false, teamNumber, program, configKind)
    }
}

object DefaultConfigs : UUIDTable("default_configs") {
    val name = varchar("name", 64)
    val program = varchar("program", 8).default("FRC")
    val configType = varchar("config_type", 16).default("match")
    val configJson = text("config_json")
    val isDefault = bool("is_default").default(false)
    val updatedAt = timestamp("updated_at")

    init {
        uniqueIndex("ux_default_configs_name_program_type", name, program, configType)
    }
}

object DeletedDefaultConfigs : Table("deleted_default_configs") {
    val name = varchar("name", 64)
    val program = varchar("program", 8).default("FRC")
    val configType = varchar("config_type", 16).default("match")
    val deletedAt = timestamp("deleted_at")

    override val primaryKey = PrimaryKey(name, program, configType)
}

/**
 * A canvas scouting form a superadmin set as the default for one season (program + year). Teams whose match config
 * has no `layout` of its own show this canvas; teams that made their own choice (even "classic") keep theirs.
 */
object SeasonCanvasDefaults : Table("season_canvas_defaults") {
    val program = varchar("program", 8)
    val year = integer("year")
    val layoutJson = text("layout_json")
    val updatedBy = varchar("updated_by", 64).nullable()
    val updatedAt = timestamp("updated_at")

    override val primaryKey = PrimaryKey(program, year)
}

object ScoutingEntries : UUIDTable("scouting_entries") {
    val ownerTeamNumber = integer("owner_team_number")
    val program = varchar("program", 8).default("FRC")
    val targetTeamNumber = integer("target_team_number").nullable()
    val eventKey = varchar("event_key", 64).nullable()
    val matchKey = varchar("match_key", 64).nullable()
    val matchNumber = integer("match_number").nullable()
    val dataJson = text("data_json")
    val submittedByUserId = reference("submitted_by_user_id", Users)
    val createdAt = timestamp("created_at")
    val isPrescout = bool("is_prescout").default(false)
    val hasDiscrepancy = bool("has_discrepancy").default(false)
    val conflictingTeams = varchar("conflicting_teams", 255).default("")
    val completenessPct = float("completeness_pct").nullable().default(null)
    /** Last change to the row, for delta sync. Null on rows written before the column existed (use createdAt). */
    val updatedAt = timestamp("updated_at").nullable()

    init {
        index("idx_scouting_entries_event_program", false, eventKey, program)
        index("idx_scouting_entries_target_team_program", false, targetTeamNumber, program)
        index("idx_scouting_entries_owner_team_program", false, ownerTeamNumber, program)
        index("idx_scouting_entries_match_key", false, matchKey)
    }
}

object PitScoutingEntries : UUIDTable("pit_scouting_entries") {
    val ownerTeamNumber = integer("owner_team_number")
    val program = varchar("program", 8).default("FRC")
    val targetTeamNumber = integer("target_team_number").nullable()
    val eventKey = varchar("event_key", 64).nullable()
    val dataJson = text("data_json")
    val submittedByUserId = reference("submitted_by_user_id", Users)
    val createdAt = timestamp("created_at")
    val isPrescout = bool("is_prescout").default(false)
    val hasDiscrepancy = bool("has_discrepancy").default(false)
    val conflictingTeams = varchar("conflicting_teams", 255).default("")
    val completenessPct = float("completeness_pct").nullable().default(null)
    /** Last change to the row, for delta sync. Null on rows written before the column existed (use createdAt). */
    val updatedAt = timestamp("updated_at").nullable()

    init {
        index("idx_pit_scouting_entries_event_program", false, eventKey, program)
        index("idx_pit_scouting_entries_target_team_program", false, targetTeamNumber, program)
        index("idx_pit_scouting_entries_owner_team_program", false, ownerTeamNumber, program)
    }
}

object QualitativeScoutingEntries : UUIDTable("qualitative_scouting_entries") {
    val ownerTeamNumber = integer("owner_team_number")
    val program = varchar("program", 8).default("FRC")
    val targetTeamNumber = integer("target_team_number").nullable()
    val eventKey = varchar("event_key", 64).nullable()
    val matchKey = varchar("match_key", 64).nullable()
    val matchNumber = integer("match_number").nullable()
    val dataJson = text("data_json")
    val submittedByUserId = reference("submitted_by_user_id", Users)
    val createdAt = timestamp("created_at")
    val isPrescout = bool("is_prescout").default(false)
    val hasDiscrepancy = bool("has_discrepancy").default(false)
    val conflictingTeams = varchar("conflicting_teams", 255).default("")
    val completenessPct = float("completeness_pct").nullable().default(null)
    /** Last change to the row, for delta sync. Null on rows written before the column existed (use createdAt). */
    val updatedAt = timestamp("updated_at").nullable()

    init {
        index("idx_qualitative_scouting_entries_event_program", false, eventKey, program)
        index("idx_qualitative_scouting_entries_match_key", false, matchKey)
        index("idx_qualitative_scouting_entries_owner_team_program", false, ownerTeamNumber, program)
    }
}

/**
 * Scouting entries deleted since a client last synced, so `GET /api/sync/entries` can tell clients to drop them.
 * `kind` is `match`, `pit` or `qual`; a row with kind `*` marks a bulk change (restore, bulk delete) after which
 * every client re-downloads the full list.
 */
object EntryTombstones : UUIDTable("entry_tombstones") {
    val kind = varchar("kind", 16)
    val entryId = varchar("entry_id", 64)
    val ownerTeamNumber = integer("owner_team_number").default(0)
    val program = varchar("program", 8).default("FRC")
    val deletedAt = timestamp("deleted_at")

    init {
        index("idx_entry_tombstones_deleted_at", false, deletedAt)
    }
}

object AppSettings : UUIDTable("app_settings") {
    val teamNumber = integer("team_number").default(0)
    val program = varchar("program", 8).default("FRC")
    val settingsJson = text("settings_json")
    val updatedAt = timestamp("updated_at")

    init {
        uniqueIndex("ux_app_settings_team_program", teamNumber, program)
    }
}

object ApiEvents : UUIDTable("api_events") {
    val eventKey = varchar("event_key", 64)
    val year = integer("year")
    val eventCode = varchar("event_code", 32).nullable()
    val name = varchar("name", 512)
    val startDate = varchar("start_date", 32).nullable()
    val endDate = varchar("end_date", 32).nullable()
    val timezone = varchar("timezone", 64).nullable()
    val dataJson = text("data_json")
    val updatedAt = timestamp("updated_at")

    init {
        uniqueIndex("ux_api_events_key", eventKey)
    }
}

object ApiTeams : UUIDTable("api_teams") {
    val eventKey = varchar("event_key", 64)
    val teamKey = varchar("team_key", 32)
    val teamNumber = integer("team_number")
    val name = varchar("name", 512).nullable()
    val nickname = varchar("nickname", 512).nullable()
    val city = varchar("city", 80).nullable()
    val state = varchar("state", 80).nullable()
    val country = varchar("country", 80).nullable()
    val opr = double("opr").nullable()
    val epa = double("epa").nullable()
    val match13xP = double("match13_xp").nullable()
    val dataJson = text("data_json")
    val updatedAt = timestamp("updated_at")

    init {
        uniqueIndex("ux_api_teams_event_team", eventKey, teamKey)
        index("idx_api_teams_event_team_number", false, eventKey, teamNumber)
        index("idx_api_teams_event_key", false, eventKey)
    }
}

object ApiMatches : UUIDTable("api_matches") {
    val matchKey = varchar("match_key", 64)
    val eventKey = varchar("event_key", 64)
    val compLevel = varchar("comp_level", 16)
    val setNumber = integer("set_number").nullable()
    val matchNumber = integer("match_number").nullable()
    val scheduledTime = long("scheduled_time").nullable()
    val actualTime = long("actual_time").nullable()
    val redTeams = text("red_teams")
    val blueTeams = text("blue_teams")
    val dataJson = text("data_json")
    val updatedAt = timestamp("updated_at")

    init {
        uniqueIndex("ux_api_matches_key", matchKey)
        index("idx_api_matches_event_key", false, eventKey)
    }
}

/**
 * One team's changes to the shared event cache. [ApiEvents], [ApiTeams] and [ApiMatches] are shared by every team and
 * written only by API sync; any user edit lands here instead. [kind] is `event`, `team` or
 * `match`, and [recordKey] is that record's event, team or match key. [patchJson] holds only the fields the team
 * changed, so later API updates to every other field still reach them. A [removed] row hides the record from this
 * team. A [created] record is one the team made itself, stored whole in [patchJson]. Once the API publishes the same
 * record the API's values win and the team's copy only fills its blanks, for as long as the row stays [created]; an
 * edit the team makes after that is an ordinary change and clears the flag.
 */
object TeamCacheOverrides : UUIDTable("team_cache_overrides") {
    val teamNumber = integer("team_number")
    val program = varchar("program", 8).default("FRC")
    val kind = varchar("kind", 16)
    val eventKey = varchar("event_key", 64)
    val recordKey = varchar("record_key", 64)
    val removed = bool("removed").default(false)
    val created = bool("created").default(false)
    val patchJson = text("patch_json").default("{}")
    val updatedAt = timestamp("updated_at")

    init {
        uniqueIndex("ux_team_cache_overrides_record", teamNumber, program, kind, eventKey, recordKey)
        index("idx_team_cache_overrides_event", false, eventKey)
    }
}

object ScoutingAlliances : UUIDTable("scouting_alliances") {
    val name = varchar("name", 128)
    val ownerTeamNumber = integer("owner_team_number")
    val program = varchar("program", 8).default("FRC")
    val eventKey = varchar("event_key", 64).nullable()
    val notes = text("notes").nullable()
    val createdAt = timestamp("created_at")
    val updatedAt = timestamp("updated_at")
    val matchConfigJson = text("match_config_json").nullable()
    val pitConfigJson = text("pit_config_json").nullable()
    val qualitativeConfigJson = text("qualitative_config_json").nullable()
    val year = integer("year").nullable()
    val eventCode = varchar("event_code", 32).nullable()
}

object AllianceMemberships : UUIDTable("alliance_memberships") {
    val allianceId = reference("alliance_id", ScoutingAlliances)
    val teamNumber = integer("team_number")
    val program = varchar("program", 8).default("FRC")
    /** ADMIN | INVITED | ACCEPTED | DECLINED */
    val status = varchar("status", 16)
    val invitedAt = timestamp("invited_at")
    val respondedAt = timestamp("responded_at").nullable()
    val disabled = bool("disabled").default(false)
    val active = bool("active").default(false)

    init {
        uniqueIndex("ux_alliance_memberships_alliance_team_program", allianceId, teamNumber, program)
        index("idx_alliance_memberships_team_active_program", false, teamNumber, active, program)
    }
}

object EpaOprHistoryCache : UUIDTable("epa_opr_history_cache") {
    val eventKey = varchar("event_key", 64)
    val oprsJson = text("oprs_json")
    val epaHistoryJson = text("epa_history_json")
    val match13HistoryJson = text("match13_history_json").default("[]")
    val updatedAt = timestamp("updated_at")

    init {
        uniqueIndex("ux_epa_opr_history_cache_event", eventKey)
    }
}

object PasswordResetTokens : UUIDTable("password_reset_tokens") {
    val userId = reference("user_id", Users).nullable()
    val email = varchar("email", 255).nullable()
    val token = varchar("token", 128)
    val expiresAt = timestamp("expires_at")
    val used = bool("used").default(false)

    init {
        uniqueIndex("ux_password_reset_tokens_token", token)
    }
}

object AllianceSelections : UUIDTable("alliance_selections") {
    val ownerKey = varchar("owner_key", 64)
    val eventKey = varchar("event_key", 64)
    val selectionJson = text("selection_json")
    val updatedAt = timestamp("updated_at")

    init {
        uniqueIndex("ux_alliance_selections_owner_event", ownerKey, eventKey)
    }
}

object MatchPlans : UUIDTable("match_plans") {
    val ownerKey = varchar("owner_key", 64)
    val eventKey = varchar("event_key", 64)
    val matchKey = varchar("match_key", 64)
    val planJson = text("plan_json")
    val updatedAt = timestamp("updated_at")

    init {
        uniqueIndex("ux_match_plans_owner_event_match", ownerKey, eventKey, matchKey)
    }
}

/** Drive-team checklists: one template row per team (matchKey = "__template__") plus one completion row per match. */
object MatchChecklists : UUIDTable("match_checklists") {
    val ownerKey = varchar("owner_key", 64)
    val eventKey = varchar("event_key", 64)
    val matchKey = varchar("match_key", 64)
    val dataJson = text("data_json")
    val updatedBy = varchar("updated_by", 64).default("")
    val updatedAt = timestamp("updated_at")

    init {
        uniqueIndex("ux_match_checklists_owner_event_match", ownerKey, eventKey, matchKey)
    }
}

/** Drive-team battery tracker: one inventory row per team (eventKey = "") plus one rotation-plan row per event. */
object BatteryTrackers : UUIDTable("battery_trackers") {
    val ownerKey = varchar("owner_key", 64)
    val eventKey = varchar("event_key", 64)
    val dataJson = text("data_json")
    val updatedBy = varchar("updated_by", 64).default("")
    val updatedAt = timestamp("updated_at")

    init {
        uniqueIndex("ux_battery_trackers_owner_event", ownerKey, eventKey)
    }
}

/**
 * Scouts' calls on who wins each match (the match predictions game, off until a team admin turns it on).
 * One row per user per match; [predictedWinner] is "red" or "blue". Scored against the synced result.
 */
object MatchPredictions : UUIDTable("match_predictions") {
    val ownerTeamNumber = integer("owner_team_number")
    val program = varchar("program", 8).default("FRC")
    val userId = varchar("user_id", 36)
    val eventKey = varchar("event_key", 64)
    val matchKey = varchar("match_key", 64)
    val predictedWinner = varchar("predicted_winner", 8)
    val createdAt = timestamp("created_at")
    val updatedAt = timestamp("updated_at")

    init {
        uniqueIndex("ux_match_predictions_user_match", userId, matchKey)
        index("idx_match_predictions_owner_program", false, ownerTeamNumber, program)
        index("idx_match_predictions_event", false, eventKey)
    }
}

object Banners : UUIDTable("banners") {
    val teamNumber = integer("team_number").default(0)
    val program = varchar("program", 8).default("FRC")
    val message = text("message")
    val bannerType = varchar("banner_type", 32).default("info")
    val isDismissible = bool("is_dismissible").default(true)
    val isExpandable = bool("is_expandable").default(false)
    val expandableMessage = text("expandable_message").default("")
    val showOnLogin = bool("show_on_login").default(false)
    val isActive = bool("is_active").default(true)
    val createdAt = timestamp("created_at")
    val updatedAt = timestamp("updated_at")
}

/** Announcements a team's admins post on the Event Info page. A blank [eventKey] shows at every event. */
object EventInfoPosts : UUIDTable("event_info_posts") {
    val teamNumber = integer("team_number")
    val program = varchar("program", 8).default("FRC")
    val eventKey = varchar("event_key", 64).default("")
    val title = varchar("title", 200).default("")
    val body = text("body").default("")
    val pinned = bool("pinned").default(false)
    val authorUsername = varchar("author_username", 64)
    val createdAt = timestamp("created_at")
    val updatedAt = timestamp("updated_at")

    init {
        index("idx_event_info_posts_team_program", false, teamNumber, program)
    }
}

/** Images and files attached to an [EventInfoPosts] row. Stored base64 in the database so every cluster node can serve them. */
object EventInfoFiles : UUIDTable("event_info_files") {
    val postId = reference("post_id", EventInfoPosts)
    val teamNumber = integer("team_number")
    val program = varchar("program", 8).default("FRC")
    val fileName = varchar("file_name", 255)
    val contentType = varchar("content_type", 128)
    val sizeBytes = long("size_bytes")
    val data = text("data")
    val createdAt = timestamp("created_at")

    init {
        index("idx_event_info_files_post", false, postId)
    }
}

/**
 * Index of binary objects (photos, attachments) kept in the object store instead of in database rows.
 * Columns that used to hold base64 now hold a reference (`blob:<id>` or `/api/blobs/<id>`); this row says where the bytes live.
 */
object BlobObjects : UUIDTable("blob_objects") {
    /** "seaweed" or "local". */
    val backend = varchar("backend", 16)
    /** SeaweedFS file id ("3,01637037d6") or a path relative to the local blob directory. */
    val storeKey = varchar("store_key", 255)
    val kind = varchar("kind", 32)
    val teamNumber = integer("team_number").nullable()
    val program = varchar("program", 8).nullable()
    val contentType = varchar("content_type", 128)
    val sizeBytes = long("size_bytes")
    val sha256 = varchar("sha256", 64)
    /** SeaweedFS replication the object was written with ("000" = one copy), so it can be re-replicated later. */
    val replication = varchar("replication", 8).default("000")
    val createdAt = timestamp("created_at")

    init {
        index("idx_blob_objects_team_program", false, teamNumber, program)
        index("idx_blob_objects_kind_created", false, kind, createdAt)
    }
}

object ChatMessages : UUIDTable("chat_messages") {
    val teamNumber = integer("team_number")
    val program = varchar("program", 8).default("FRC")
    val groupName = varchar("group_name", 64)
    val userId = reference("user_id", Users)
    val username = varchar("username", 64)
    val content = text("content")
    val createdAt = timestamp("created_at")
    val reactionsJson = text("reactions_json").default("{}")
    val isEdited = bool("is_edited").default(false)
    /** Hidden by an admin: only admins still get the message. */
    val isHidden = bool("is_hidden").default(false)
    val updatedAt = timestamp("updated_at").nullable()

    init {
        index("idx_chat_messages_team_group_program", false, teamNumber, groupName, program)
        index("idx_chat_messages_team_group_created", false, teamNumber, groupName, createdAt)
    }
}

object UserChatLastRead : UUIDTable("user_chat_last_read") {
    val userId = reference("user_id", Users)
    val groupName = varchar("group_name", 64)
    val lastReadAt = timestamp("last_read_at")

    init {
        uniqueIndex("ux_user_chat_last_read_user_group", userId, groupName)
    }
}

object ChatGroups : UUIDTable("chat_groups") {
    val teamNumber = integer("team_number")
    val program = varchar("program", 8).default("FRC")
    val groupName = varchar("group_name", 64)
    val createdByUserId = reference("created_by_user_id", Users).nullable()
    val createdAt = timestamp("created_at")
    val allowedRoles = text("allowed_roles").default("[]")
    val allowedUserIds = text("allowed_user_ids").default("[]")

    init {
        uniqueIndex("ux_chat_groups_team_program_name", teamNumber, program, groupName)
    }
}

object PushSubscriptions : UUIDTable("push_subscriptions") {
    val userId = reference("user_id", Users)
    val endpoint = text("endpoint")
    val p256dh = varchar("p256dh", 255)
    val auth = varchar("auth", 255)
    val createdAt = timestamp("created_at")

    init {
        uniqueIndex("ux_push_subscriptions_endpoint", endpoint)
    }
}

object FcmConfigs : UUIDTable("fcm_config") {
    val projectId = varchar("project_id", 128).default("")
    val apiKey = varchar("api_key", 128).default("")
    val appId = varchar("app_id", 128).default("")
    val messagingSenderId = varchar("messaging_sender_id", 128).default("")
    /** The iOS app registered in the same Firebase project (GoogleService-Info.plist); the macOS build shares it. */
    val appleAppId = varchar("apple_app_id", 128).default("")
    val appleApiKey = varchar("apple_api_key", 128).default("")
    val serviceAccountJson = text("service_account_json").default("")
    val vapidKey = varchar("vapid_key", 255).default("")
    val enabled = bool("enabled").default(false)
    val updatedAt = timestamp("updated_at")
}

object FcmDeviceTokens : UUIDTable("fcm_device_tokens") {
    val userId = reference("user_id", Users)
    val deviceToken = varchar("device_token", 512)
    val platform = varchar("platform", 32).default("android")
    val updatedAt = timestamp("updated_at")

    init {
        uniqueIndex("ux_fcm_device_tokens_token", deviceToken)
        index("idx_fcm_device_tokens_user", false, userId)
    }
}

/**
 * A team's Slack connection. Tokens are AES-GCM encrypted with [com.obsidianscout.auth.ClusterSecretService.getDataEncryptionKey]
 * and never leave the server. [rulesJson] is a list of [com.obsidianscout.slack.SlackChannelRule].
 */
object SlackIntegrations : UUIDTable("slack_integrations") {
    val teamNumber = integer("team_number")
    val program = varchar("program", 8).default("FRC")
    val enabled = bool("enabled").default(false)
    val botTokenEnc = text("bot_token_enc").default("")
    val appTokenEnc = text("app_token_enc").default("")
    val workspaceId = varchar("workspace_id", 32).default("")
    val workspaceName = varchar("workspace_name", 128).default("")
    val workspaceUrl = varchar("workspace_url", 255).default("")
    val botUserId = varchar("bot_user_id", 32).default("")
    val botId = varchar("bot_id", 32).default("")
    val rulesJson = text("rules_json").default("[]")
    val userLinksJson = text("user_links_json").default("{}")
    val status = varchar("status", 32).default("disconnected")
    val statusDetail = text("status_detail").default("")
    val lastEventAt = timestamp("last_event_at").nullable()
    val updatedAt = timestamp("updated_at")
    val updatedBy = varchar("updated_by", 64).default("")

    init {
        uniqueIndex("ux_slack_integrations_team_program", teamNumber, program)
    }
}

/** Invalidations on their way to other nodes' sockets (see LiveInvalidationRelay). Rows last a few minutes. */
object LiveInvalidations : UUIDTable("live_invalidations") {
    val originNode = varchar("origin_node", 36)
    val teamNumber = integer("team_number").nullable()
    val program = varchar("program", 8).default("")
    val eventKey = varchar("event_key", 64).nullable()
    /** Comma-separated topic names. */
    val topics = text("topics")
    val createdAt = timestamp("created_at")

    init {
        index("idx_live_invalidations_created", false, createdAt)
    }
}

/**
 * Slack messages that matched a channel rule, with the users who should see them. Written once by the node holding
 * the team's Slack socket; every node tails it to push banners to its own WebSocket clients. Kept 7 days.
 */
object SlackNotifications : UUIDTable("slack_notifications") {
    val teamNumber = integer("team_number")
    val program = varchar("program", 8).default("FRC")
    val slackEventId = varchar("slack_event_id", 128)
    val channelId = varchar("channel_id", 32)
    val channelName = varchar("channel_name", 128).default("")
    val authorName = varchar("author_name", 128).default("")
    val text = text("text").default("")
    val permalink = text("permalink").default("")
    /** JSON object: Obsidianscout user id -> true when that user was mentioned. */
    val targetsJson = text("targets_json").default("{}")
    val push = bool("push").default(false)
    val createdAt = timestamp("created_at")

    init {
        uniqueIndex("ux_slack_notifications_event", teamNumber, program, slackEventId)
        index("idx_slack_notifications_created", false, createdAt)
    }
}

/** A user's own choice for Slack banners: "all", "mentions" or "none". No row means "all". */
object SlackUserPreferences : UUIDTable("slack_user_preferences") {
    val userId = reference("user_id", Users)
    val preference = varchar("preference", 16).default("all")
    val updatedAt = timestamp("updated_at")

    init {
        uniqueIndex("ux_slack_user_preferences_user", userId)
    }
}

object ClusterSecrets : UUIDTable("cluster_secrets") {
    val keyName = varchar("key_name", 64)
    val keyValue = text("key_value")
    val updatedAt = timestamp("updated_at")

    init {
        uniqueIndex("ux_cluster_secrets_key_name", keyName)
    }
}

object ClusterNotificationLocks : UUIDTable("cluster_notification_locks") {
    val lockKey = varchar("lock_key", 128)
    val claimedByNode = varchar("claimed_by_node", 64)
    val claimedAt = timestamp("claimed_at")
    val expiresAt = timestamp("expires_at")

    init {
        uniqueIndex("ux_cluster_notification_locks_key", lockKey)
    }
}

/** Each team's latest API sync status, shared so every cluster node shows the same thing. */
object SyncStatuses : UUIDTable("sync_statuses") {
    val teamNumber = integer("team_number")
    val program = varchar("program", 8)
    val statusJson = text("status_json")
    val updatedAt = timestamp("updated_at")

    init {
        uniqueIndex("ux_sync_statuses_team_program", teamNumber, program)
    }
}

object AnalyticsReports : UUIDTable("analytics_reports") {
    val ownerTeamNumber = integer("owner_team_number")
    val program = varchar("program", 8).default("FRC")
    val userId = reference("user_id", Users)
    val title = varchar("title", 128)
    val category = varchar("category", 64).default("General")
    val description = text("description").nullable()
    val configJson = text("config_json")
    val isShared = bool("is_shared").default(false)
    val isDefault = bool("is_default").default(false)
    val createdAt = timestamp("created_at")
    val updatedAt = timestamp("updated_at")

    init {
        index("idx_analytics_reports_team_program", false, ownerTeamNumber, program)
        index("idx_analytics_reports_user", false, userId)
    }
}

object UserSessions : UUIDTable("user_sessions") {
    val userId = reference("user_id", Users)
    val clientType = varchar("client_type", 32).default("web") // "web", "mobile", "api"
    val deviceName = varchar("device_name", 255).default("Unknown Device")
    val userAgent = text("user_agent").default("")
    val ipAddress = varchar("ip_address", 64).default("")
    val deviceId = varchar("device_id", 128).nullable()
    val createdAt = timestamp("created_at")
    val lastActiveAt = timestamp("last_active_at")
    val expiresAt = timestamp("expires_at").nullable()

    init {
        index("idx_user_sessions_user", false, userId)
        index("idx_user_sessions_user_device", false, userId, deviceId)
    }
}

/**
 * Read-only tokens home-screen widgets use to fetch their snapshot while the app is closed.
 * Each token belongs to one device login ([sessionId]); signing out or revoking that session kills it.
 * Only a SHA-256 hash of the token is stored.
 */
object WidgetTokens : UUIDTable("widget_tokens") {
    val userId = reference("user_id", Users)
    val sessionId = javaUUID("session_id")
    val tokenHash = varchar("token_hash", 64)
    val platform = varchar("platform", 16).default("")
    /** Comma-separated widget kinds the device currently has on its home screen; pushes go only where they matter. */
    val placedWidgets = varchar("placed_widgets", 512).default("")
    /** Event the last snapshot was built for; used to find who to tell when that event's schedule changes. */
    val eventKey = varchar("event_key", 64).default("")
    val createdAt = timestamp("created_at")
    val lastUsedAt = timestamp("last_used_at").nullable()
    val expiresAt = timestamp("expires_at")

    init {
        uniqueIndex("ux_widget_tokens_hash", tokenHash)
        index("idx_widget_tokens_user", false, userId)
        index("idx_widget_tokens_session", false, sessionId)
    }
}

/** Secret links calendar apps read a scout's shifts with (calendar/CalendarFeedService.kt). Only a SHA-256 hash is stored. */
object CalendarFeedTokens : UUIDTable("calendar_feed_tokens") {
    val userId = reference("user_id", Users)
    val tokenHash = varchar("token_hash", 64)
    val createdAt = timestamp("created_at")
    val lastUsedAt = timestamp("last_used_at").nullable()

    init {
        uniqueIndex("ux_calendar_feed_tokens_hash", tokenHash)
        index("idx_calendar_feed_tokens_user", false, userId)
    }
}

object ReportedErrors : UUIDTable("reported_errors") {
    /** SERVER | CLIENT_JS */
    val errorType = varchar("error_type", 32)
    val errorMessage = text("error_message")
    val errorStack = text("error_stack").nullable()
    val requestDetails = text("request_details").nullable()
    val clientIp = varchar("client_ip", 64).nullable()
    val teamNumber = integer("team_number").nullable()
    val program = varchar("program", 16).nullable()
    val userRole = varchar("user_role", 32).nullable()
    val username = varchar("username", 128).nullable()
    /** OPEN | RESOLVED */
    val status = varchar("status", 32).default("OPEN")
    val createdAt = timestamp("created_at")
    val resolvedAt = timestamp("resolved_at").nullable()
    val resolvedBy = varchar("resolved_by", 128).nullable()

    init {
        index("idx_reported_errors_created_at", false, createdAt)
        index("idx_reported_errors_type_status", false, errorType, status)
    }
}

object PasskeyCredentials : UUIDTable("passkey_credentials") {
    val userId = reference("user_id", Users)
    val credentialId = text("credential_id")          // Base64url-encoded credential ID
    val publicKeyCose = text("public_key_cose")        // Base64url-encoded COSE public key
    val signCount = long("sign_count").default(0)
    val aaguid = varchar("aaguid", 64).default("")
    val friendlyName = varchar("friendly_name", 128).default("Passkey")
    val createdAt = timestamp("created_at")
    val lastUsedAt = timestamp("last_used_at").nullable()

    init {
        uniqueIndex("ux_passkey_credentials_credid", credentialId)
        index("idx_passkey_credentials_user", false, userId)
    }
}

object PasskeyChallenges : UUIDTable("passkey_challenges") {
    val challenge = varchar("challenge", 256)   // Base64url random challenge string
    val userId = reference("user_id", Users).nullable()
    val flow = varchar("flow", 16)             // "register" | "authenticate"
    val expiresAt = timestamp("expires_at")

    init {
        index("idx_passkey_challenges_challenge", false, challenge)
    }
}

object ScoutingAssignments : UUIDTable("scouting_assignments") {
    val ownerTeamNumber = integer("owner_team_number")
    val program = varchar("program", 8).default("FRC")
    val eventKey = varchar("event_key", 64)
    val assignedUserId = reference("assigned_user_id", Users)
    val assignmentType = varchar("assignment_type", 32) // MATCH | PIT | QUALITATIVE
    val matchKey = varchar("match_key", 64).nullable()
    val matchNumber = integer("match_number").nullable()
    val compLevel = varchar("comp_level", 16).nullable()
    val targetTeamNumber = integer("target_team_number").nullable()
    val allianceColor = varchar("alliance_color", 16).nullable()
    val status = varchar("status", 32).default("PENDING") // PENDING | IN_PROGRESS | COMPLETED | SKIPPED
    val notes = text("notes").nullable()
    val createdByUserId = reference("created_by_user_id", Users).nullable()
    val createdAt = timestamp("created_at")
    val updatedAt = timestamp("updated_at")
    val completedAt = timestamp("completed_at").nullable()
    val reminderMinutesBefore = integer("reminder_minutes_before").nullable()
    val pushReminderSentAt = timestamp("push_reminder_sent_at").nullable()
    val emailReminderSentAt = timestamp("email_reminder_sent_at").nullable()
    val scoutGroup = varchar("scout_group", 64).nullable() // pit scout group name; members of one group share a target
    /** Set when an admin puts a second scout on this robot on purpose (planned double-scouting). */
    val doubleScout = bool("double_scout").default(false)

    init {
        index("idx_scouting_assignments_team_event", false, ownerTeamNumber, eventKey, program)
        index("idx_scouting_assignments_event_program", false, eventKey, program)
        index("idx_scouting_assignments_user", false, assignedUserId)
        index("idx_scouting_assignments_user_event", false, assignedUserId, program, ownerTeamNumber, eventKey)
        index("idx_scouting_assignments_status", false, status)
        index("idx_scouting_assignments_type", false, assignmentType)
        index("idx_scouting_assignments_match_team", false, eventKey, matchNumber, targetTeamNumber)
    }
}

object GamepadProfiles : UUIDTable("gamepad_profiles") {
    val ownerTeamNumber = integer("owner_team_number").default(0)
    val program = varchar("program", 8).default("FRC")
    val profileId = varchar("profile_id", 128)
    val name = varchar("name", 128)
    val description = text("description").default("")
    val controllerType = varchar("controller_type", 32).default("xbox")
    val selectedGamepadId = varchar("selected_gamepad_id", 128).nullable()
    val enabled = bool("enabled").default(true)
    val showTooltips = bool("show_tooltips").default(true)
    val hapticEnabled = bool("haptic_enabled").default(true)
    val hapticStrength = double("haptic_strength").default(1.0)
    val profileJson = text("profile_json")
    val updatedByUsername = varchar("updated_by_username", 64).default("")
    val updatedAt = timestamp("updated_at")

    init {
        uniqueIndex("ux_gamepad_profiles_team_program_id", ownerTeamNumber, program, profileId)
        index("idx_gamepad_profiles_team_program", false, ownerTeamNumber, program)
    }
}

object SharedLinks : UUIDTable("shared_links") {
    val token = varchar("token", 64).uniqueIndex("ux_shared_links_token")
    val ownerTeamNumber = integer("owner_team_number")
    val program = varchar("program", 8).default("FRC")
    val createdByUsername = varchar("created_by_username", 64)
    val title = varchar("title", 128)
    val description = text("description").nullable()
    val resourceType = varchar("resource_type", 32)
    val targetEventKey = varchar("target_event_key", 64).nullable()
    val shareMode = varchar("share_mode", 24).default("live_query")
    val queryConfigJson = text("query_config_json")
    val snapshotDataJson = text("snapshot_data_json").nullable()
    val accessScope = varchar("access_scope", 24).default("public")
    val allowedTeams = text("allowed_teams").nullable()
    val pinHash = varchar("pin_hash", 255).nullable()
    val redactPrivateNotes = bool("redact_private_notes").default(true)
    val redactScoutNames = bool("redact_scout_names").default(false)
    val createdAt = timestamp("created_at")
    val expiresAt = timestamp("expires_at").nullable()
    val isRevoked = bool("is_revoked").default(false)
    val revokedAt = timestamp("revoked_at").nullable()
    val revokedByUsername = varchar("revoked_by_username", 64).nullable()
    val viewCount = integer("view_count").default(0)
    val lastAccessedAt = timestamp("last_accessed_at").nullable()

    init {
        index("idx_shared_links_team_prog", false, ownerTeamNumber, program)
        index("idx_shared_links_token", false, token)
        index("idx_shared_links_expires", false, expiresAt)
    }
}

object SharedLinkAccessLogs : UUIDTable("shared_link_access_logs") {
    val sharedLinkId = reference("shared_link_id", SharedLinks)
    val accessedAt = timestamp("accessed_at")
    val ipAddress = varchar("ip_address", 64).nullable()
    val userAgent = varchar("user_agent", 255).nullable()
    val userTeamNumber = integer("user_team_number").nullable()
    val username = varchar("username", 64).nullable()

    init {
        index("idx_shared_link_access_logs_link", false, sharedLinkId)
    }
}


/**
 * A backup file being uploaded in parts and then imported in the background (see BackupUploadService). Parts keep
 * every request under a proxy's body limit (Cloudflare refuses bodies over 100 MB), and the background import keeps
 * every request short (Cloudflare gives up on a response after 100 s). Kept in the database rather than on one node
 * because the peer load balancer and cloudflared can send each part to a different node. Rows expire within a day.
 */
object BackupUploads : UUIDTable("backup_uploads") {
    val userId = varchar("user_id", 64)
    val teamNumber = integer("team_number")
    val program = varchar("program", 8)
    val isSuperAdmin = bool("is_super_admin")
    /** "team" or "global", as asked for when the upload started. */
    val requestedScope = varchar("requested_scope", 16)
    val fileName = varchar("file_name", 255)
    val totalBytes = long("total_bytes")
    val chunkSize = integer("chunk_size")
    val totalChunks = integer("total_chunks")
    /** uploading, importing, done or failed. */
    val state = varchar("state", 16)
    val reportJson = text("report_json").nullable()
    val error = text("error").nullable()
    val createdAt = timestamp("created_at")
    /** Moves on every part received and, while importing, on the import's heartbeat. */
    val updatedAt = timestamp("updated_at")

    init {
        index("idx_backup_uploads_user", false, userId)
        index("idx_backup_uploads_updated", false, updatedAt)
    }
}

/** The parts of a [BackupUploads] file, deleted as soon as the import has read them. */
object BackupUploadChunks : Table("backup_upload_chunks") {
    val uploadId = javaUUID("upload_id")
    val chunkIndex = integer("chunk_index")
    val data = blob("data")
    override val primaryKey = PrimaryKey(uploadId, chunkIndex)
}

/**
 * A backup export built in the background and kept in parts until the browser has downloaded them (see
 * BackupExportService). Building can outlast Cloudflare's 100 s response limit and a long download outlasts Ktor's
 * 60 s idle read timeout, so the page waits for the build and then fetches one part per request. Rows expire within
 * a couple of hours.
 */
object BackupExports : UUIDTable("backup_exports") {
    val userId = varchar("user_id", 64)
    val teamNumber = integer("team_number")
    val program = varchar("program", 8)
    /** "scouting" or "entire". */
    val exportType = varchar("export_type", 16)
    /** "obsidiandb" or "csv". */
    val format = varchar("format", 16)
    /** "team" or "global". */
    val scope = varchar("scope", 16)
    val fileName = varchar("file_name", 255)
    val contentType = varchar("content_type", 64)
    /** building, done or failed. */
    val state = varchar("state", 16)
    val totalBytes = long("total_bytes").default(0L)
    val totalChunks = integer("total_chunks").default(0)
    val error = text("error").nullable()
    val createdAt = timestamp("created_at")
    /** Moves on the build's heartbeat and on every part downloaded. */
    val updatedAt = timestamp("updated_at")

    init {
        index("idx_backup_exports_user", false, userId)
        index("idx_backup_exports_updated", false, updatedAt)
    }
}

/** The parts of a finished [BackupExports] file, deleted once downloaded or expired. */
object BackupExportChunks : Table("backup_export_chunks") {
    val exportId = javaUUID("export_id")
    val chunkIndex = integer("chunk_index")
    val data = blob("data")
    override val primaryKey = PrimaryKey(exportId, chunkIndex)
}


/**
 * Server-operator feature flags (#84). One row per flag that was changed from its built-in default
 * ([com.obsidianscout.config.FeatureFlags.KNOWN]). State is "off", "teams", "percent" or "on".
 */
object FeatureFlagsTable : UUIDTable("feature_flags") {
    val flagKey = varchar("flag_key", 64)
    val state = varchar("state", 16).default("off")
    /** JSON list of {"teamNumber":n,"program":"FRC"} for the "teams" state. */
    val teamsJson = text("teams_json").default("[]")
    val percent = integer("percent").default(0)
    val updatedBy = varchar("updated_by", 64).default("")
    val updatedAt = timestamp("updated_at")

    init {
        uniqueIndex("ux_feature_flags_key", flagKey)
    }
}

/** Small per-user settings that follow the user to every device, e.g. pinned pages (#17). */
object UserPreferences : UUIDTable("user_preferences") {
    val userId = reference("user_id", Users)
    val prefKey = varchar("pref_key", 64)
    val valueJson = text("value_json")
    val updatedAt = timestamp("updated_at")

    init {
        uniqueIndex("ux_user_preferences_user_key", userId, prefKey)
    }
}

/**
 * Comments on teams in a pick list (#52). [ownerKey] is the same team-only key the pick lists use
 * ([com.obsidianscout.scouting.AllianceSelectionService.pickListOwnerKey]), so alliance partners never see them.
 */
object PickListComments : UUIDTable("pick_list_comments") {
    val ownerKey = varchar("owner_key", 64)
    val eventKey = varchar("event_key", 64)
    val teamNumber = integer("team_number")
    val authorUserId = varchar("author_user_id", 36).default("")
    val authorName = varchar("author_name", 64).default("")
    /** "pro", "con" or "note". */
    val kind = varchar("kind", 8).default("note")
    val body = text("body")
    val createdAt = timestamp("created_at")
    val updatedAt = timestamp("updated_at")
    val deleted = bool("deleted").default(false)

    init {
        index("ix_pick_list_comments_owner_event", false, ownerKey, eventKey)
    }
}

/**
 * A reviewer's decision on two match entries for the same robot that disagree (#28). [choice] is "entry"
 * (use [chosenEntryId]), "average" or "both_ok".
 */
object EntryResolutions : UUIDTable("entry_resolutions") {
    val ownerTeamNumber = integer("owner_team_number")
    val program = varchar("program", 8).default("FRC")
    val eventKey = varchar("event_key", 64)
    val matchKey = varchar("match_key", 64)
    val targetTeamNumber = integer("target_team_number")
    val choice = varchar("choice", 16)
    val chosenEntryId = varchar("chosen_entry_id", 64).nullable()
    val resolvedBy = varchar("resolved_by", 64).default("")
    val resolvedAt = timestamp("resolved_at")

    init {
        uniqueIndex("ux_entry_resolutions_slot", ownerTeamNumber, program, eventKey, matchKey, targetTeamNumber)
    }
}

/** The last battery / storage / pending-upload report from a scout's device (#76). Only kept while the team opts in. */
object ScoutDeviceStatuses : UUIDTable("scout_device_status") {
    val userId = reference("user_id", Users)
    val teamNumber = integer("team_number")
    val program = varchar("program", 8).default("FRC")
    val batteryPct = integer("battery_pct").nullable()
    val charging = bool("charging").nullable()
    val pendingEntries = integer("pending_entries").default(0)
    val freeStorageMb = integer("free_storage_mb").nullable()
    val platform = varchar("platform", 16).default("")
    val updatedAt = timestamp("updated_at")

    init {
        uniqueIndex("ux_scout_device_status_user", userId)
    }
}

/** Shared per-event strength numbers for Compare Events (#50). Public API data: no team column, not in team backups. */
object EventStrengthCache : UUIDTable("event_strength_cache") {
    val eventKey = varchar("event_key", 64)
    val program = varchar("program", 8).default("FRC")
    val statsJson = text("stats_json")
    val updatedAt = timestamp("updated_at")

    init {
        uniqueIndex("ux_event_strength_cache_key", eventKey, program)
    }
}

/** One run of the season rollover wizard (#98), with what is needed to undo it for 7 days. */
object SeasonRollovers : UUIDTable("season_rollovers") {
    val teamNumber = integer("team_number")
    val program = varchar("program", 8).default("FRC")
    val fromYear = integer("from_year")
    val toYear = integer("to_year")
    val previousSettingsJson = text("previous_settings_json")
    val previousConfigsJson = text("previous_configs_json")
    val summaryJson = text("summary_json").default("{}")
    val performedBy = varchar("performed_by", 64).default("")
    val performedAt = timestamp("performed_at")
    val undoneAt = timestamp("undone_at").nullable()

    init {
        index("ix_season_rollovers_team", false, teamNumber, program)
    }
}

/** Per-user encrypted External AI API configuration (OpenAI, Anthropic, Gemini, etc.). */
object UserExternalAiConfigs : Table("user_external_ai_configs") {
    val userId = javaUUID("user_id").references(Users.id, onDelete = ReferenceOption.CASCADE)
    val provider = varchar("provider", 32).default("openai")
    val baseUrl = varchar("base_url", 512).default("")
    val model = varchar("model", 128).default("")
    val apiKeyEnc = text("api_key_enc").default("")
    val keyHint = varchar("key_hint", 32).default("")
    val updatedAt = timestamp("updated_at")

    override val primaryKey = PrimaryKey(userId)
}

/**
 * A change the assistant drafted for review (AGENT_ASSISTANT_PLAN). Nothing in [payloadJson] touches team data until a
 * reviewer approves it; it is then applied through the normal service with the requesting user's own access.
 */
object AgentProposals : UUIDTable("agent_proposals") {
    val ownerTeamNumber = integer("owner_team_number")
    val program = varchar("program", 8).default("FRC")
    val eventKey = varchar("event_key", 64).nullable()
    val kind = varchar("kind", 48)
    val title = varchar("title", 200)
    val rationale = text("rationale").default("")
    val payloadJson = text("payload_json")
    val baseFingerprint = varchar("base_fingerprint", 64).default("")
    /** draft | pending | applied | rejected | failed | expired | withdrawn */
    val status = varchar("status", 16)
    val createdByUserId = varchar("created_by_user_id", 36)
    val createdByName = varchar("created_by_name", 64).default("")
    val threadId = varchar("thread_id", 36).nullable()
    val origin = varchar("source", 48).default("assistant_chat")
    val model = varchar("model", 160).default("")
    val reviewedByUserId = varchar("reviewed_by_user_id", 36).nullable()
    val reviewedByName = varchar("reviewed_by_name", 64).nullable()
    val reviewNote = text("review_note").nullable()
    val resultJson = text("result_json").nullable()
    /** The preview as the reviewer saw it when deciding; decided proposals show this, not a fresh one (which would
     *  flag an applied change as clashing with itself). */
    val decidedPreviewJson = text("decided_preview_json").nullable()
    val createdAt = timestamp("created_at")
    val updatedAt = timestamp("updated_at")
    val reviewedAt = timestamp("reviewed_at").nullable()
    val expiresAt = timestamp("expires_at")

    init {
        index("ix_agent_proposals_owner_status", false, ownerTeamNumber, program, status)
        index("ix_agent_proposals_owner_created", false, ownerTeamNumber, program, createdAt)
        index("ix_agent_proposals_creator", false, createdByUserId)
        index("ix_agent_proposals_creator_created", false, createdByUserId, createdAt)
    }
}

/** Append-only history of each proposal: created, edited, submitted, approved, applied, failed, rejected, withdrawn, expired. */
object AgentProposalEvents : UUIDTable("agent_proposal_events") {
    val proposalId = javaUUID("proposal_id").references(AgentProposals.id, onDelete = ReferenceOption.CASCADE)
    val ownerTeamNumber = integer("owner_team_number")
    val program = varchar("program", 8).default("FRC")
    val action = varchar("action", 24)
    val actorUserId = varchar("actor_user_id", 36).default("")
    val actorName = varchar("actor_name", 64).default("")
    val detail = text("detail").default("")
    val at = timestamp("at")

    init {
        index("ix_agent_proposal_events_proposal", false, proposalId)
        index("ix_agent_proposal_events_owner", false, ownerTeamNumber, program)
    }
}

/** Server-backed assistant chat threads for cross-device sync and proposal linking. */
object AssistantThreads : UUIDTable("assistant_threads") {
    val ownerTeamNumber = integer("owner_team_number")
    val program = varchar("program", 8).default("FRC")
    val userId = varchar("user_id", 36)
    val eventKey = varchar("event_key", 64).default("")
    val title = varchar("title", 200).default("New chat")
    val messagesJson = text("messages_json").default("[]")
    val messageCount = integer("message_count").default(0)
    val createdAt = timestamp("created_at")
    val updatedAt = timestamp("updated_at")

    init {
        index("ix_assistant_threads_user_event", false, ownerTeamNumber, program, userId, eventKey)
    }
}

/** Background agent automations triggered on schedules or live events. */
object AgentAutomations : UUIDTable("agent_automations") {
    val ownerTeamNumber = integer("owner_team_number")
    val program = varchar("program", 8).default("FRC")
    val name = varchar("name", 140)
    val description = text("description").default("")
    val instruction = text("instruction")
    /** schedule | new_matches | match_completed | scouting_submitted | manual */
    val triggerType = varchar("trigger_type", 32)
    val triggerConfigJson = text("trigger_config_json").default("{}")
    /** approval | autonomous */
    val executionMode = varchar("execution_mode", 20).default("approval")
    val enabled = bool("enabled").default(true)
    val eventKey = varchar("event_key", 64).nullable()
    val createdByUserId = varchar("created_by_user_id", 36)
    val createdByName = varchar("created_by_name", 64).default("")
    val lastRunAt = timestamp("last_run_at").nullable()
    val nextRunAt = timestamp("next_run_at").nullable()
    /** idle | running | ok | skipped | error */
    val lastStatus = varchar("last_status", 24).default("idle")
    val lastSummary = text("last_summary").default("")
    val runCount = integer("run_count").default(0)
    val createdAt = timestamp("created_at")
    val updatedAt = timestamp("updated_at")

    init {
        index("ix_agent_automations_owner_enabled", false, ownerTeamNumber, program, enabled)
        index("ix_agent_automations_trigger_enabled", false, triggerType, enabled)
    }
}

/** Execution log for background agent automations. */
object AgentAutomationRuns : UUIDTable("agent_automation_runs") {
    val automationId = javaUUID("automation_id").references(AgentAutomations.id, onDelete = ReferenceOption.CASCADE)
    val ownerTeamNumber = integer("owner_team_number")
    val program = varchar("program", 8).default("FRC")
    val triggerReason = varchar("trigger_reason", 160).default("")
    val executionMode = varchar("execution_mode", 20).default("approval")
    /** running | ok | skipped | error */
    val status = varchar("status", 24).default("running")
    val summary = text("summary").default("")
    val proposalIdsJson = text("proposal_ids_json").default("[]")
    val logJson = text("log_json").default("[]")
    val startedAt = timestamp("started_at")
    val finishedAt = timestamp("finished_at").nullable()

    init {
        index("ix_agent_automation_runs_auto_started", false, automationId, startedAt)
        index("ix_agent_automation_runs_owner_started", false, ownerTeamNumber, program, startedAt)
    }
}

/** Unused one-time codes for signing up to a team that has an admin ([com.obsidianscout.auth.AdminApprovalService]). */
object AdminApprovalCodes : UUIDTable("admin_approval_codes") {
    val teamNumber = integer("team_number")
    val program = varchar("program", 8).default("FRC")
    val codeHash = varchar("code_hash", 64)
    /** The only role the code can be used to sign up with. */
    val role = varchar("role", 16).default("ADMIN")
    val createdBy = varchar("created_by", 64)
    val expiresAt = timestamp("expires_at")

    init {
        uniqueIndex("ux_admin_approval_codes_hash", codeHash)
    }
}

/** Unused one-time codes that lift the sign-up age block on a device ([com.obsidianscout.auth.AgeReactivationService]). */
object AgeReactivationCodes : UUIDTable("age_reactivation_codes") {
    val codeHash = varchar("code_hash", 64)
    val createdBy = varchar("created_by", 64)
    val expiresAt = timestamp("expires_at")

    init {
        uniqueIndex("ux_age_reactivation_codes_hash", codeHash)
    }
}

/**
 * Accounts locked because the person may be under 13, and what was done about them ([com.obsidianscout.auth.AgeHoldService]).
 * The user id is plain text, so the record outlives the account. Never add an age, a name or an address here.
 */
object AgeHolds : UUIDTable("age_holds") {
    val userId = varchar("user_id", 36)
    val teamNumber = integer("team_number")
    val program = varchar("program", 8).default("FRC")
    /** BIRTH_DATE (they entered one under 13) | ADMIN (a team admin said so, and can undo it) | SITE_ADMIN (a superadmin said so) */
    val origin = varchar("source", 16)
    /** HELD | RELEASED | DELETED */
    val status = varchar("status", 16)
    val createdAt = timestamp("created_at")
    val resolvedAt = timestamp("resolved_at").nullable()
    val resolvedBy = varchar("resolved_by", 64).nullable()

    init {
        index("ix_age_holds_user", false, userId)
    }
}

/** Chat messages reported by users ([ChatReportService]). User ids are plain text, so a report outlives the accounts in it. */
object ChatReports : UUIDTable("chat_reports") {
    val teamNumber = integer("team_number")
    val program = varchar("program", 8).default("FRC")
    val messageId = varchar("message_id", 36)
    val groupName = varchar("group_name", 64)
    /** The message as it was when it was reported. */
    val messageContent = text("message_content")
    val messageSentAt = timestamp("message_sent_at")
    val reportedUserId = varchar("reported_user_id", 36)
    val reportedUsername = varchar("reported_username", 64)
    val reporterUserId = varchar("reporter_user_id", 36)
    val reporterUsername = varchar("reporter_username", 64)
    val reason = varchar("reason", 32)
    val details = text("details").default("")
    /** OPEN | DISMISSED | REMOVED (the message was deleted) | EDITED (a reviewer changed the message) | HIDDEN (only admins still see it) */
    val status = varchar("status", 16).default("OPEN")
    val createdAt = timestamp("created_at")
    val resolvedBy = varchar("resolved_by", 64).nullable()
    val resolvedAt = timestamp("resolved_at").nullable()

    init {
        index("ix_chat_reports_status_team", false, status, teamNumber, program)
        index("ix_chat_reports_reporter", false, reporterUserId, createdAt)
    }
}

/**
 * Links that let people scout for a team without an account ([com.obsidianscout.guest.GuestLinkService]). Left out of
 * backups on purpose: restoring an old one must not reopen a leaked link.
 */
object GuestLinks : UUIDTable("guest_links") {
    val token = varchar("token", 64).uniqueIndex("ux_guest_links_token")
    val teamNumber = integer("team_number")
    val program = varchar("program", 8).default("FRC")
    val title = varchar("title", 120)
    /** SCOUT | ANALYTICS | CUSTOM, never an admin role. */
    val role = varchar("role", 16).default("SCOUT")
    /** Comma-separated: match, pit, qual. */
    val forms = varchar("forms", 32)
    /** JSON list of the analysis pages a CUSTOM link opens. */
    val pagesJson = text("pages_json").default("[]")
    /** JSON object of form name to the ids of fields the admin hid from guests. */
    val excludedFieldsJson = text("excluded_fields_json").default("{}")
    val pinHash = varchar("pin_hash", 255).nullable()
    /** Goes up when the PIN changes, which ends every open guest session of this link. */
    val credentialVersion = integer("credential_version").default(1)
    val qrOnly = bool("qr_only").default(false)
    /** The hidden account this link's entries belong to. */
    val guestUserId = reference("guest_user_id", Users)
    val createdByUsername = varchar("created_by_username", 64)
    val createdAt = timestamp("created_at")
    val expiresAt = timestamp("expires_at")
    val revokedAt = timestamp("revoked_at").nullable()
    val uploadCount = integer("upload_count").default(0)
    val lastUsedAt = timestamp("last_used_at").nullable()

    init {
        index("ix_guest_links_team", false, teamNumber, program)
        index("ix_guest_links_user", false, guestUserId)
    }
}
