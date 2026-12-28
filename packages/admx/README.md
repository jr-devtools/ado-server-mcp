# Group Policy / Intune template

Administrative template for the managed machine policy of `ado-server-mcp` (Windows). Both settings are machine
settings stored under `HKLM\SOFTWARE\Policies\JR DevTools\ado-server-mcp`:

| Setting | Registry value | Type | Meaning |
| --- | --- | --- | --- |
| Policy file | `PolicyFile` | `REG_SZ` / `REG_EXPAND_SZ` | Path to a JSON policy file, e.g. on a share. In `REG_EXPAND_SZ` only `%ProgramData%`, `%SystemDrive%`, `%SystemRoot%` and `%windir%` are expanded (to their fixed machine values); other variables are not, because users can set them. |
| Policy (JSON) | `PolicyJson` | `REG_MULTI_SZ` or `REG_SZ` | The policy JSON itself. |

Both are loaded when present and merged with `C:\ProgramData\JR DevTools\ado-server-mcp\policy.json`, the user's own
`--policy` and the collection policy. The most restrictive setting wins. An unreadable or invalid source stops the server.

## Group Policy

1. Copy `ado-server-mcp.admx` to `C:\Windows\PolicyDefinitions` (or the central store
   `\\<domain>\SYSVOL\<domain>\Policies\PolicyDefinitions`) and `en-US\ado-server-mcp.adml` to its `en-US` folder.
2. Open the Group Policy editor: Computer Configuration > Administrative Templates > JR DevTools > MCP Server for
   Azure DevOps Server.

## Intune

Devices > Configuration > Import ADMX: upload `ado-server-mcp.admx` and `en-US/ado-server-mcp.adml`, then create a
configuration profile of type "Imported Administrative templates" and set the two settings.

## Example registry export

```
Windows Registry Editor Version 5.00

[HKEY_LOCAL_MACHINE\SOFTWARE\Policies\JR DevTools\ado-server-mcp]
"PolicyFile"="\\\\fileserver\\policies\\ado-server-mcp.json"
"PolicyJson"="{\"readOnly\":false,\"deniedActions\":[\"wit_work_item_write:delete\"],\"requireCollectionPolicy\":true}"
```
