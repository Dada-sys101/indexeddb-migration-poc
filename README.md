# IndexedDB Migration PoC — Real Device Harness

日常助手 Stage 3 的独立真机验证页面，仅包含测试数据与迁移验证逻辑，不包含主项目业务代码或真实用户数据。

## Test environments

- iPhone Safari normal tab
- iPhone Home Screen standalone PWA
- iPhone Safari Private Browsing (record separately)
- Physical Android device with stable Chrome

## Test procedure

1. Fill in device model, OS version, browser version and test mode.
2. Run the 10-round stress test.
3. Close the browser or PWA completely and reopen the site.
4. Run the reopen verification.
5. Export the JSON evidence.

Expected state:

- `activeSchema` is `v2`
- migration journal is `ACTIVE`
- source and target counts match: 50 entities and 10 pending rows
- two non-extractable AES-GCM `CryptoKey` objects survive close and reopen
- no plaintext `data` or `payload` fields exist in v2 records

## GitHub Pages

Publish from the `main` branch and repository root. The expected URL is:

`https://dada-sys101.github.io/indexeddb-migration-poc/`

This repository is a test harness, not a production application.
