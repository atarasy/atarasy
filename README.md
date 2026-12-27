# Atarasy

**The reference hub. What a member opens.**

[Ataraxia](https://github.com/atarasy/ataraxia) is the constitution. [Valence](https://github.com/atarasy/valence) is the specification and the engine underneath an offer. Atarasy is the screen a person is asked to sign, drawn by a party to no transaction (clause 54), and the one implementation of the hub that carries this name. A fork may claim Ataraxia conformance; it may not use the name.

----

## What it does

The hub provides these surfaces and carries their calls to the engine.

- **Serves the screen.** A single page that renders what `GET /offers/{id}/approval` returns: each candidate with its maker and its carrier (clause 12), the alternatives the agent considered and the argument against taking it (clause 59), what was left out and which published rule left it out (clause 36), and whether the one reminder has gone (clause 33). Text from data fields, in the hub's own type. The order of the candidates, the alternatives and the exclusions is the presenter's agent's, which is the one thing here a presenter chooses, and it is a list of text either way (clause 54).
- **Confirms with a passkey.** A member's signing key is an Ed25519 key carried inside the passkey's user handle: 32 bytes of private scalar and 32 of public key, set when the passkey is made. The household is named after that key (`key:` and the base64url SHA-256 of its public key, §13.2), and its mandate reference is that name with a label derived from the same key, so a second device rebuilds both from the handle. The public key is registered at `/_identities` under the household's name. After the person verifies, the page reads the handle, signs the canonical bytes of what is being confirmed (a decided set, §10.5; a statement; a withdrawal; a mandate version, §16.1), and discards the key; only the signature is sent. The hub's server never sees a private key and signs nothing on anyone's behalf (clause 35). Until 2026-09-16 the confirmation was the passkey's own assertion; what changed and what it costs is in `src/shared/encoding.ts`.
- **Lets a person set their own protections** (§16). A cooling window and a daily ceiling are recorded as a mandate, signed the same way a decided set is: a whole version of the record each time, because a change to one protection is a signature over all of them, and a screen that sent one field would ask for a signature over what it had not shown. While a cooling window is open a decided set can be taken back.
- **Carries the screen's calls to the engine** under `/api`, because the engine sets no CORS headers and should not, and refuses every other route. A hub that forwarded whatever it was handed would put the engine's whole surface behind a page anyone can open, and the reference engine authenticates nobody by design.

What is declined is sent as a decision, not left as silence. That is the event the specification exists for.

## Three clients, one design

This hub, the [iOS client](ios/README.md) and the [Android client](android/README.md) all render the same Inbox, Limits and Account design (vault `80`, rebuilt 2026-09-23), each in English and Japanese: Inbox lists every shop's offers and boxes by arrival, across "At home" and "Proposals"; Limits states the mandate's protections as sentences; Account holds records, recovery and account deletion. The Android client ports the same design onto its independent Kotlin canonical contract, Credential Manager passkey boundary, authenticated member decisions, statements, cooling-window withdrawals and encrypted reconciliation journal, with a Compose phone/tablet shell. Android deployment remains gated on a reviewed release signing certificate, Digital Asset Links publication and release-device acceptance.

The iOS app is in TestFlight, internal group only, build 1.0 (5). The pilot is one device per household: a second device or a reinstall reaches a locked private-node screen by design (vault `81`). A second option, deriving the ledger key from the passkey, is to be measured by the procedure in vault `81` §6 before anything is built; the two-device measurement has not yet run.

## Building the authenticated member Inbox

```sh
bun scripts/build-member-web.ts /path/to/member-web-assets
```

Serve the generated `index.html` at `/member-web/` and `app.js` at `/member-web/app.js` on the HTTPS origin configured in the hosted Valence member service. Route the Inbox endpoints to the member service on the same origin. The Inbox uses `/auth/*`, `/offers`, `/offers/{id}` and its `/approval` and `/statement` children, `/_node/mandates/{id}`, `/member/mandates/{list,prepare,submit}`, `/member/decisions/prepare`, `/member/withdrawals/prepare`, `/member/withdrawals/eligible/{offer}`, `/member/statements/prepare`, and `/member/operations/{id}` and its `/submit`, `/outcome` and `/cancel` children. Pass through its bearer authentication and private response headers. Serve the HTML with `Cache-Control: no-store`, `X-Content-Type-Options: nosniff` and a Content Security Policy that includes `frame-ancestors 'none'`.

For the existing Vercel member service, assemble the reviewed Valence API build and Inbox into one release directory.

```sh
bun scripts/build-member-web-release.ts production /path/to/reviewed/valence/experiments/member-postgres /path/to/built-valence-api "$REVIEWED_API_FINGERPRINT" /path/to/new-member-release
```

Use the same Valence revision for the package path and API build. Take the input fingerprint from the reviewed build log. The assembler checks the API identity and contents, binds the Inbox to the selected environment and writes the combined fingerprint to a new manifest. The handler serves the two Inbox assets with `no-store`, `nosniff` and a CSP that pins the stylesheet and script path. All existing API and native association requests remain with Valence. The build is local. Match the deployed fingerprint, custom origin, ingress headers and actual Bun runtime before treating a release as verified.

This Inbox enrolls an invited passkey, signs in to a Valence member session, reads the presenters assigned to the session and signs out. In Limits, an invited member can review and sign their initial mandate. The browser confirms the recorded terms with an authenticated read. Valence requires the household and mandate binding before it accepts decisions. The onboarding server candidate creates that binding when a newly invited ordinary member signs the original mandate from first sign-in. Existing and imported mandates still need their established binding procedure. Presenter access still comes from the member’s invitation and server grants. Digital offers with a signed, bound mandate and a carriage quote can be kept for self or declined. With the Valence withdrawal discovery route, a member who signs in with the original passkey can withdraw the current eligible decision from a fresh tab. For an eligible physical delivery, the member can review the collection record, dispute used or missing goods, and approve the goods charge. The review shows carriage separately. The browser verifies the frozen review before and after passkey confirmation. The Inbox saves an unresolved submission’s operation ID, type and review or outcome digests in local browser storage before sending it. The same passkey can check its result from a fresh tab in that browser. Submitting requires browser storage and cross-tab locking. The browser removes the reference when it confirms the result or cancellation. Clearing browser data removes the reference. The build uses the `production` Valence environment by default. Set `ATARASY_MEMBER_WEB_ENVIRONMENT` for a controlled deployment with another environment name. The browser clears the session from page memory on exit. Existing reference households need an authorised account migration before using this Inbox for their existing records.

## Running the synthetic reference Hub

```
ATARASY_SYNTHETIC_REFERENCE=1 VALENCE_ENGINE_URL=http://localhost:8787 VALENCE_PRESENTERS=reference-merchant bun run src/server.ts
```

| Variable | What |
|---|---|
| `ATARASY_SYNTHETIC_REFERENCE` | set to `1` for the synthetic reference hub |
| `VALENCE_ENGINE_URL` | a loopback HTTP or HTTPS engine containing only synthetic data |
| `VALENCE_REFERENCE_TOKEN` | the same 64-character lowercase hexadecimal token for the engine, Hub and sample publisher. Supply it as a server-side environment variable |
| `ATARASY_LISTEN_HOST` | defaults to `127.0.0.1`; set to `::1` for IPv6 loopback |
| `VALENCE_PRESENTERS` | the presenters it asks, comma separated. Clause 8: an engine lists offers per presenter and never a household's union, so the union is made here, on the person's side. A deployment reads these from the registry (§17); the reference is told them |
| `PORT` | default 8790 |

The engine listens on 8787 unless `PORT` says otherwise, and it has to be told the hub's hostname, because that is the name a passkey signs for: `VALENCE_RP_ID` equal to the host the page is opened at, which is `localhost` here. It refuses to start without one (specification §14b), and without `VALENCE_RECOVERY_GRACE_DAYS`, which has no recommended figure either. **Since question 58 this is load-bearing for every mandate change too, not only for passkey assertions**: the hub signs a mandate version over `valence.mandate.2` and `location.hostname`, and the engine verifies it against its own `VALENCE_RP_ID`, so a page opened under any other name (a second domain, an IP address, a preview URL) signs versions the engine refuses with `422 bad_signature`.

Open the page, name a household, create a passkey. The page then shows the two references a shop needs. Offers presented to that household appear when a presenter places them; each opens to the approval screen, where every candidate is kept or returned by a tap and the set is confirmed once.

## Running it locally (OPS-01)

The reference hub requires a loopback listener and upstream. Keep its engine on synthetic data, and run the hub directly from the browser without a reverse proxy or tunnel. A publicly reachable member deployment requires gateway and engine authorisation for member-specific resources.

The member track with no production account: no Stripe, no WorkOS, no `api-dev`. The engine runs in memory and this hub runs on `localhost`; nothing here reads the Vox workbench or the member API (see the last paragraph below).

Use Bun 1.4.5 or newer for Atarasy. The hub checks this minimum at startup. Use `bun install --frozen-lockfile` in Atarasy and follow the sibling repositories' own runtime and install requirements.

Download the archive for your platform from a [Bun security release](https://github.com/oven-sh/bun/releases/tag/bun-v1.4.5), verify its published checksum and place the extracted binary on your PATH.

Clone the four repositories side by side in one parent directory of your choosing (for example `~/Documents/GitHub`, or a fresh directory made for a walkthrough); each checkout keeps its own repository's name (`valence`, `atarasy`, `ataraxia`, `vox`). This repository's `bun test` looks for the engine at `../valence/engine` unless `VALENCE_ENGINE_DIR` says otherwise.

Generate a fresh token for the scratch environment. Use the same value in the three server-side commands that follow. Launching the engine and Hub as child processes of the shell holding this variable lets both inherit it.

```
export VALENCE_REFERENCE_TOKEN="$(openssl rand -hex 32)"
```

Start the engine, from the `valence` checkout's `engine/`:

```
bun install
VALENCE_EXPLORATION_RATE=0.2 VALENCE_RECOVERY_GRACE_DAYS=3 VALENCE_RP_ID=localhost bun run src/server.ts
```

`VALENCE_EXPLORATION_RATE` has no recommended figure (specification §5) and the engine refuses to start without one; `0.2` is what `test/hub.test.ts` and the conformance suites use. Then, in this repository:

```
bun install --frozen-lockfile
ATARASY_SYNTHETIC_REFERENCE=1 VALENCE_ENGINE_URL=http://localhost:8787 VALENCE_PRESENTERS=sample-presenter bun run src/server.ts
```

Open `http://localhost:8790`, name a household and create a passkey (a platform authenticator such as Touch ID; a person has to be at the device for this step). The page then shows the household id. With both running, put a sample offer in front of that household:

```
bun scripts/present-sample.ts <household-id-shown-on-the-page>
```

The script registers a presenter named `sample-presenter`, the name `VALENCE_PRESENTERS` above names, so the offer it places reaches this hub's list. It publishes a one-product catalogue and presents an offer carrying the alternative and the argument against that clause 59 requires, the way `test/hub.test.ts` seeds one. Reload the hub's list, decline or keep the line, and confirm the set with the passkey. See `scripts/present-sample.ts` for what each step does and why every run publishes a fresh product rather than reusing the last one.

**Resetting.** Stop the engine and this hub, then start the engine again: it holds nothing on disk by default, so it comes back with no offers and no households. Clear this hub's site data for `localhost:8790` in the browser too, since its local storage is where a household's label and mandate reference are kept and the engine's restart alone does not touch the browser. In Chrome, go to Settings → Privacy and security → Site settings → View permissions and data stored across sites, search `localhost`, and remove the `localhost:8790` entry. In Safari, go to Settings → Privacy → Manage Website Data, search `localhost`, and remove it. `scripts/present-sample.ts` keeps its presenter and merchant keys in `.ops01/sample-presenter.json` (git-ignored); delete it for fresh keys, or leave it, since a restarted engine has no record of the old ones either way and accepts them being registered again.

**This hub reads the engine directly and never the member API.** The Vox workbench and the member API (`valence/experiments/member-postgres`) are a separate track: the workbench speaks only to the member API's `/presenter/*` routes, which this reference engine does not have. An offer a shop places through the Vox workbench does not appear here; it appears in the iOS and Android clients, which read the member API. Running the member track and the Vox track locally at the same time is two unconnected pairs of processes, not one system that shares offers between them.

## Checks

```
bun install --frozen-lockfile
bun run typecheck
bun test            # needs the engine: a checkout of atarasy/valence beside this one, or VALENCE_ENGINE_DIR
```

Android checks run separately from `android/` with `./gradlew testDebugUnitTest assembleDebug lintDebug`.

`test/hub.test.ts` starts the engine and the hub, seeds a presenter the way a deployment does, and then does what the screen does after the button: lists what is waiting, reads the approval, registers a P-256 key and confirms a set with an assertion built the way an authenticator builds one. The button itself is the one thing it cannot press.

## What it does not do

- **It does not draft.** Candidates, alternatives and the argument against come from the agent that composed the offer, through the engine. The hub refuses to render a screen that does not carry them, and this page shows that refusal rather than filling the gap.
- **Cooling and the daily ceiling can be set here; co-signers cannot be managed here.** The person may loosen these protections alone where the existing mandate names no co-signers. Where it names some, a loosening needs all of them and this screen cannot collect their signatures. The out-of-network ceiling is not editable here. Purchase co-signatures were withdrawn with §16.4 on 2026-09-12.
- **Gifts onward.** A gift is a lineage edge signed by the giver, and §7.1 takes a bare signature, which a passkey cannot make. So this hub keeps for the household only.
- **It does not know about an offer until a presenter it asks has presented one.** Nothing in the specification tells a hub that an offer was presented; the decided copy arrives (§13.2), the presented one does not. So this hub asks each presenter it is configured with. That is an open question in the specification's §15, added the day this was written, and it works only for presenters the person already deals with.
- **It does not tell a presenter who a member is.** An offer names a household and a mandate, and both are the credential's id here rather than anything the person typed. How a presenter comes to know them is between the household and the presenter, outside the specification, so the screen shows the person both and leaves the handing over to them. What the person types is a label this browser keeps.
- **It holds nothing of the member's but a name and a credential id**, in the browser's local storage. The node is the engine's hub side (§13.2); this is the screen in front of it.

## Licence

MIT.
