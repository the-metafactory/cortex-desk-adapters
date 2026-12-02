# cortex-desk-adapters v0.4.0

## Reminders access check

- `desk-reminders-mac --check-access`, given as the only argument, asks macOS for full Reminders access and exits before it reads a request or saves a reminder (#66). It exits 0 when access is granted and 3 when it is refused, so `threva setup` can ask for access and leave the reminder writer out when the grant is refused. Combined with any writer option, it is refused as an unknown argument.
