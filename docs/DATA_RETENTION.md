# How Long Data Is Kept

The server deletes old personal data by itself. The [privacy policy](/privacy) promises these times.

| Data | Kept for | Setting |
|---|---|---|
| Chat messages, on the website and in the app | 1 year | `chat_days` |
| Chat reports | 5 years after they're closed, or after they're made if nobody closes them | `chat_report_days` |
| Error reports and server log files | 90 days | `error_log_days` |
| Who opened a shared link | 90 days | `link_visit_days` |
| The scout's name on scouting entries | 2 years | `scout_name_days` |
| Accounts nobody uses | 2 years, with a warning 30 days before | `inactive_account_days`, `inactive_warning_days` |
| Security events | 90 days, or 1 year for admin actions | `security.retention_days`, `security.admin_action_retention_days` |
| Automatic backups | 30 days | `auto_backup.retention_days` |

## The first time

Nothing is deleted at first. Superadmins get a notification, and an email if they have an address, that says how much would go. Deleting starts 7 days later and can't be undone, so make a backup first if you want to keep a copy.

## Good to know

- **Scouting entries stay.** After 2 years they show "Deleted User" instead of the scout. Notes and photos in them aren't changed. Entries sent with a guest link stay with that link.
- **Some accounts are never removed for being unused:** superadmins, accounts locked by the age rule, and a team's last admin. Without an admin, the next person to sign up for the team would get its data.
- **Warnings need working email.** If someone has an email address and the warning can't be sent, their account stays until it can.
- **Restoring a backup** brings old data back. The next cleanup removes it again.

## Changing it

Add this to `config/app-config.json` on every server, with only the settings you want to change, and restart:

```json
"data_retention": {
  "enabled": true,
  "chat_days": 365
}
```

A setting of `0` keeps that kind of data. `"enabled": false` stops everything in the table except security events and backups. If you change a time, change section 10 of the privacy policy too.
