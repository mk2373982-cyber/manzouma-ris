# Site risk acceptance — direct LAN HTTP exception

**Policy:** MedCore binds to loopback (`127.0.0.1`) by default. Workstations must use a same-host TLS reverse proxy with a trusted certificate. This form applies only when a site cannot deploy that proxy and requests the explicit direct-LAN-HTTP exception. It does not authorize public Internet exposure.

> **Do not fill this form with patient data.** It is an operational approval record. A signed copy must be retained by the facility and reviewed before the expiry date.

## Risk being accepted

Direct LAN HTTP does not encrypt or authenticate the transport. A device or person able to observe or alter traffic on the relevant network may read patient/clinical/financial data, capture session cookies, or modify requests. HTTP security controls in MedCore do not provide confidentiality or integrity for the network link. A VPN that terminates outside the facility network is not a substitute for TLS between each workstation and the MedCore server.

## Required conditions before enabling the exception

- The system is restricted to a dedicated, access-controlled private clinical network; guest Wi-Fi and unmanaged devices are isolated.
- The server has no public IP listener and no Internet port-forward, DMZ, public load balancer, public tunnel, or inbound rule from `Any`.
- Windows Firewall and any network firewall permit only the exact MedCore TCP port from the documented clinical subnet(s), on Private/Domain profiles. Verify the effective rules after installation.
- Administrative access to the server and network equipment is limited, logged, and protected by unique credentials.
- The facility has documented incident response, secure backups, and a migration plan to a TLS reverse proxy.
- The exception has a named owner and an expiry/review date. Renew only after a new risk review.

If any condition cannot be met, do not enable direct LAN HTTP; deploy TLS or keep the system local to the server.

## Facility approval

| Field | Site entry |
|---|---|
| Facility / site name |  |
| MedCore server asset / room |  |
| Approved MedCore port |  |
| Permitted private subnet(s) and VLAN |  |
| Network/security owner |  |
| Clinical privacy / compliance approver |  |
| Reason TLS proxy is not currently feasible |  |
| Compensating controls and verification evidence |  |
| Approval date (UTC) |  |
| Expiry / next review date |  |
| Migration target date for TLS |  |

### Required signatures

By signing, the approvers confirm they understand that the clinical traffic is unencrypted, that the exception is limited to the private subnets documented above, and that the deployment must not be exposed directly to the Internet.

| Approver role | Name | Signature | Date |
|---|---|---|---|
| Facility owner / authorized representative |  |  |  |
| Clinical privacy / compliance officer |  |  |  |
| IT / network security owner |  |  |  |

## Explicit technical opt-in

Only after all approvals are signed, set the following machine environment variables for the MedCore process and restart the service:

```text
MEDCORE_BIND_HOST=192.168.1.10
MEDCORE_ALLOW_INSECURE_LAN_HTTP=1
```

Set `MEDCORE_BIND_HOST` to the server's exact RFC1918 private IPv4 interface address (replace the example above). MedCore rejects all non-private interfaces, including a wildcard bind if any attached IPv4 interface is not private. Manually create the narrow firewall allow rule described above; the installer deliberately does not create a direct HTTP rule. Configure the client connection wizard with the private HTTP origin only for the approved subnet. Revoke the exception by removing `MEDCORE_ALLOW_INSECURE_LAN_HTTP`, restoring loopback binding, and restarting the service.

A configured `RIS_PUBLIC_ORIGIN` must remain an HTTPS origin. This form never authorizes an HTTP public origin.
