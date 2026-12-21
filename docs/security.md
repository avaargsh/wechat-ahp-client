# Security

## Invariants

1. No public inbound port on the development machine.
2. Relay never stores repo contents, Codex credentials, SSH keys, or Agent Host connection tokens.
3. Deep links carry opaque attention IDs only.
4. WeChat notification text must not contain full commands, source code, secrets, or full local paths.
5. Approval requires a live authoritative Host check; no offline approval queue.
6. Resolve is idempotent and version-checked.
7. The default decision surface exposes only **Allow Once** and **Reject**.
8. A paired mobile session is scoped to exactly one `machineId`.
9. A user can explicitly revoke the paired token at the Relay; clearing mobile local storage alone is not revocation.

## Connector authentication

`CONNECTOR_TOKEN` authenticates the outbound VS Code connector to the relay. It is sent in the WebSocket Authorization header, never in a URL.

## Mobile device pairing

The normal mobile flow no longer depends on a shared default bearer token.

1. The authenticated VS Code connector asks the relay for a pairing ticket.
2. Relay issues a random one-time code with a 5-minute TTL.
3. The Mini Program claims the code once.
4. Relay exchanges it for a random 256-bit mobile session token.
5. The mobile session is scoped to the machine that created the pairing ticket.
6. Attention list/detail/resolve endpoints enforce that machine scope.

Pairing codes are deleted after a successful claim. Mobile sessions currently live in relay memory and therefore intentionally expire on relay restart; persistence is a later hardening step.

## Device unpair and credential revocation

A paired Mini Program device can call `DELETE /api/session` with its current
`Authorization: Bearer <paired-session-token>`. On success the Relay removes
**only that token** (204 No Content), immediately denying new API requests using
it (401). Any pending one-shot WeChat notification consent held by that session
is also removed. Other paired devices and the native Coding Agent session are
unaffected.

The legacy `MOBILE_TOKEN` development bypass is not a paired device session:
`DELETE /api/session` refuses it (403) and must not be used for real-device
acceptance. A second delete with the revoked token yields 401. This server-side
revocation is in-memory, matching the existing in-memory session store.

The Mini Program clears its local token only on successful revocation or a
confirmed 401. On a network/timeout error it keeps the token and asks the user
to retry: local-only logout would falsely imply the remote credential was
invalidated. Revocation denies **future** requests; an already-authorized and
in-flight approval may still complete, so do not describe it as cancellation of
an existing Host action. Later multi-device UI must expose server-side device
inventory and targeted revocation before claiming remote device management.

## WeChat identity binding

When `WX_APPID` and `WX_APP_SECRET` are configured together, pairing also requires a fresh `wx.login()` code. The relay exchanges that temporary code with WeChat's server-side code2Session endpoint and binds the resulting OpenID to the relay-side mobile session.

- `session_key` is never sent to the Mini Program.
- OpenID is not returned in the mobile session response.
- the Mini Program only sees `wechatLinked: true`.
- if WeChat verification fails, pairing fails closed and no mobile session is issued.

When both WeChat credentials are absent, identity verification is disabled so tourist/local development remains possible.

For transitional local development only, setting `MOBILE_TOKEN` enables the old unscoped bearer-token path. There is no default `dev-mobile` fallback anymore.

## Subscription-message wake-up

Notification consent is explicit and treated as one-shot:

1. the Mini Program calls `requestSubscribeMessage` for the configured template;
2. only an accepted result enables the next relay notification;
3. a new live pending Attention triggers at most one send per OpenID + Attention ID;
4. the relay consumes notification consent after that send attempt.

The notification projection intentionally has no placeholders for command text, prompt text, repository paths, working directories, session titles, or tool input. The only dynamic placeholder currently supported is `{{kind}}`, mapped to a generic category such as “命令执行” or “文件修改”. The deep link contains only the opaque Attention ID.

`WX_SUBSCRIBE_TEMPLATE_DATA` defines template field names because WeChat template schemas are account-specific. The relay obtains an API access token server-side and never exposes it to the Mini Program.

The current send journal and notification consent state are in memory. A relay restart therefore loses them; snapshot reconciliation does not send notifications, which avoids replaying old pending approvals after restart.

## Fail closed

If the connector is offline, the relay cannot confirm current Host state. Approval therefore fails rather than being queued for later execution.

## Dependency graph and audit boundary

The Mini Program compiles an existing Taro 4.3.3 project using
`taro build --type weapp`. Taro CLI eagerly loads its historical template
module even during a normal build, so **removing the dependency outright
breaks the build** (verified by real CI #45002966265 with
`Cannot find module 'download-git-repo'`).

A scoped root override
`@tarojs/cli@4.3.3>download-git-repo: link:./packages/taro-template-download-blocked`
therefore provides an auditable local CommonJS compatibility module. Importing
it has no network or subprocess side effects. Invoking it always throws
`ERR_TARO_REMOTE_TEMPLATE_DISABLED`; **remote template initialization via
that dependency is intentionally unsupported**. The vulnerable upstream
`download-git-repo` and `git-clone` packages are absent from the pinned
lockfile. Taro CLI upgrades must recheck this exact override and installed
graph before accepting a newer dependency graph.

`pnpm test:toolchain` now tests the locked graph and imports the module from
the **actual Taro CLI dependency resolution path**, verifying that a remote
clone request is refused. Previous loopback archive-download/Got tests applied
to the now-removed upstream downloader and are no longer relevant to the
supported build-only contract; do not resurrect remote template downloads
without an independent security design and tests. Real Taro compilation must
still pass frozen-install/typecheck/test/build CI.

The full and production `pnpm audit` gates remain enabled and fail closed.
The full gate requests Low-and-up advisory details before applying its
High/Critical threshold. A mismatch between details and severity totals fails
even if both High and Critical are zero. Unapproved dependency install scripts
remain blocked; the current build scripts listed in `allowBuilds` are denied.
The old expired GHSA-8jmw-wjr8-2x66 exception was **removed**, not extended.
Any audit tooling error is a RED gate, not a reason to assume there are no
high-severity advisories. The workspace overrides for follow-redirects, Joi,
node-forge, etc. remain unchanged. This is not proof of production WeChat-device
acceptance, independent review, or permission to merge protected effects.
