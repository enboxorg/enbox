---
"@enbox/dwn-sdk-js": patch
"@enbox/dwn-server": patch
---

feat(dwn-sdk-js,dwn-server): add `inlineDataOnly` option for `RecordsRead` and enable it over WebSocket transport so `<= 30 KB` records return inline `entry.encodedData` without opening streams or querying the `DataStore`
