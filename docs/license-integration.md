# MK MedCore license integration contract

## Authoritative verifier and current dashboard

MedCore verifies licenses locally in `lib/licensing.js`; activation is stored in the central server's SQLite `system_license` row. `vendor-portal/server.js` is the existing MK License Dashboard source. No client workstation stores or requires a facility license. Every workstation and Smart Helper feature is resolved against the central server's verified license and its signed feature list.

### Signed token wire format

A license is one UTF-8 text token with three dot-separated parts:

```text
MRIS1.<payload-base64url-no-padding>.<signature-base64url-no-padding>
```

- Signature: Ed25519 (Node.js `crypto.sign(null, bytes, privateKey)` / `crypto.verify(null, bytes, publicKey, signature)`).
- Signed bytes: the ASCII/UTF-8 string `MRIS1.` followed by the exact payload base64url segment. Do not parse/re-serialize before signature verification.
- Public key: Ed25519 SPKI PEM. The shipped verifier has `DEFAULT_PUBLIC_KEY_PEM`; `RIS_LICENSE_PUBLIC_KEY` can override it for deployments/tests. The dashboard's `RIS_LICENSE_PUBLIC_KEY_PEM` identifies the client public key against which its signing key is checked.
- Payload: compact JSON, UTF-8, encoded with Node `base64url`. Required fields: `v: 1`, `hardware_id`, `facility_name`, `facility_mode`, `expires_at`, `issued_at`. Optional fields: `plan_type` and `features` (known keys only).
- `hardware_id`: `MK-XXXX-XXXX-XXXX`, uppercase hexadecimal. It is the first 12 uppercase hex characters of SHA-256 over `manzouma-ris-hwid-v1|<motherboard UUID>|<processor ID>|<lowercase hostname>`, grouped 4-4-4. Windows probes use the system product UUID then MachineGuid fallback; macOS uses IOPlatformUUID; Linux uses DMI product UUID then machine-id. The hostname is part of the current v1 fingerprint.
- `facility_mode`: exactly `radiology`, `lab`, `clinic`, `physio`, or `polyclinic`.
- `expires_at`: an ISO-8601 UTC timestamp for exact-duration licenses, a legacy UTC date `YYYY-MM-DD` (valid through that date), or lowercase `lifetime`.
- Plans issued by the Dashboard: `14d` (trial), `30d` (monthly), `365d` (annual), `lifetime`; the verifier preserves `plan_type` and validates expiry independently. Older Dashboard options such as `90d`, `custom_days`, and `custom` remain verifiable as signed entitlements for compatibility. A 14-day trial is an explicitly signed license; MedCore does not grant an implicit trial on install.
- `features`: omitted/empty means no add-ons; currently recognized paid key is `prior_studies_archive`. Unknown feature keys invalidate the license.

Dashboard and MedCore must use the same Ed25519 keypair. Previously the dashboard could initialize a fresh local keypair that did not match MedCore's embedded public key, display a warning, and still issue tokens; these tokens then failed MedCore's signature check. The dashboard now refuses both new issuance and renewal/upgrade when its public key does not match the configured MedCore public key, and reports `LICENSE_SIGNING_KEY_MISMATCH`. Configure the intended signing private key only on the controlled Dashboard host and the corresponding public key in MedCore. The dashboard source is present in this repository; no alternate license format or replacement generator is needed.

**Private-key handling:** MedCore and its installers contain only the public key. Keep the signing private key outside this repository, client workstations, installers, backups distributed to customers, and support bundles. Never use the Dashboard's public-key synchronization endpoint as a substitute for controlled key management or silently rotate the trust anchor: a public-key change requires the matching MedCore deployment plan.

## Operational behavior and limitations

- Fresh installs are `missing` / locked until an administrator activates a valid signed token. Authentication, license status/activation, diagnostics and authorized backup/recovery remain available.
- For source development only, `npm run dev:license -- --mode <radiology|lab|clinic|physio|polyclinic>` starts a loopback-only process for the selected facility mode (radiology is the default; `MEDCORE_DEV_FACILITY_MODE=lab npm run dev:license` is also supported). Every mode has its own persistent SQLite database, uploads, branding, logs, backups and config under `.medcore-dev/<mode>/`. Existing v1 radiology data at `.medcore-dev/radiology.db` remains in place and is reused; no sandbox is moved, deleted or reset. The process presents a clearly marked non-commercial state for the selected mode only when no license key is stored; normal Ed25519 verification remains unchanged, and invalid/expired keys are not converted into development licenses. Paid add-ons are not enabled. The command never targets ordinary MedCore data paths and is disabled for `NODE_ENV=production`, packaged binaries and Windows service mode. Authentication, authorization, CSRF, patient privacy and clinical-data protections remain in force. Do not use this development command for production or real patient data.
- The signed token binds to the central server, not clients. In a client/server deployment, clients inherit the server's verified mode and add-ons.
- License verification is offline and does not call a vendor service. This is useful for isolated facilities, but offline verification cannot learn about a remote revocation until a new license/trust-anchor change reaches the server.
- Hardware binding is an identifier, not tamper-proof hardware attestation. Firmware/board/CPU/hostname changes, virtual-machine migration, OS image cloning, or unavailable platform identifiers can change the ID; authorized reissue is required. The hostname being part of v1 is a compatibility constraint and should not be changed casually after issuance.
- The clock rollback check uses persisted observed timestamps with a five-minute tolerance. A sufficiently privileged local administrator can tamper with the clock/database/host; no offline-only check can promise resistance to a determined owner of the server. Ensure Windows time synchronization and retain verified backups.
- Expiry blocks new writes immediately; the license key, records, settings, reports, attachments and accounts are not deleted, encrypted or migrated by expiry. Authenticated read-only API access plus existing protected backup/export/restore facilities are retained for recovery.

## Release verification notes

Automated tests use ephemeral Ed25519 keys and test fixture data only. They do not prove the vendor's production private key matches the public key shipped in a particular Windows installer; the Dashboard's keypair match status and a production-key integration check must be confirmed before commercial release. Installer workflows are defined in `.github/workflows/installers.yml`; CI can verify those builds, but physical Windows installation, in-place upgrade, hardware replacement and service/network behavior still require a Windows test machine.
