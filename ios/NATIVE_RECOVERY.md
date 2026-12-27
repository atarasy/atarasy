# Native member recovery

The configured account exposes a separate recovery screen. Recovery setup stays closed unless trusted application configuration supplies `AtarasyRecoveryNoticeChannel`, an opaque token for a delivery route independent of the named recoverer. The app never invents a fallback channel.

## Key and share placement

Each installation has a recovery-only P-256 agreement key in a non-synchronizing `WhenUnlockedThisDeviceOnly` Keychain item. Registration binds its public key to the current session credential with a fresh WebAuthn assertion. It does not grant private-node reads.

Before configuring recovery, the owner obtains the helper fingerprint in person or through a contact channel they already trust. The helper reads it from the device's locally stored key. Before approving a recovery request, the helper similarly obtains the request fingerprint directly from the replacement device's owner. The app compares the full SHA-256 fingerprint to the exact recipient key before creating a share packet or sending a preparation request. A fingerprint copied from an unverified message from the recovery host does not authenticate the other person. Existing policies created before the fingerprint check need a fresh review before reuse.


The owner splits the existing 256-bit private-node key into three 64-byte shares. The construction chooses independent random values A and B and uses C = key XOR A XOR B:

| Participant | Stored components |
|---|---|
| Device | A, B |
| Named recoverer | B, C |
| Host | C, A |

Every pair has all three components and reconstructs the key. One share is missing one uniformly random component. Reconstruction requires two different participant labels and verifies their overlapping component before producing a key.

The device share remains installation-bound in Keychain. The recoverer share is sealed to the named recoverer's public key with ephemeral P-256 ECDH, HKDF-SHA256 and AES-256-GCM. Packet authenticated data binds the profile, purpose, owner, recoverer, configuration/request reference and epoch. The host receives its opaque share, the encrypted recoverer packet and the ledger-key digest.

## Lost-device flow

A replacement installation asks the owner for the fingerprint they received directly from the helper. It compares the fingerprint to the configured helper digest before creating a separate P-256 requester key. Before installing the recovered key, it matches the registered helper key to that fingerprint and checks the completed request's household, helper, policy version and requester key. The helper opens the configuration packet locally and sends the share in the encrypted release. The helper also signs the exact request and release with its member passkey. The helper never receives the host share or ledger-key digest.

The release contains the 64-byte share and a 32-byte HMAC-SHA256, sealed in the existing AES-GCM packet. The HMAC key uses HKDF-SHA256 with the static P-256 agreement between the confirmed helper and requester keys. Its versioned context binds the owner, helper, request ID, epoch and both public keys. The requester checks the tag against the independently confirmed helper key before it combines any shares.

The replacement device receives recovery material after the trusted service worker records independent delivery. The owner projection supplies the encrypted release, host share and expected key digest. After authenticating the helper, the app reconstructs the key and compares its digest. Before installing it, `MemberPrivateNode` authenticates and decrypts every hosted record with that exact key. A wrong helper, wrong key, malformed packet, changed scope or damaged ciphertext leaves Keychain unchanged and the node in `recoveryRequired`.

For a new recovery, update both clients before the helper approves. An already completed release made by an older client requires a new request and a fresh approval from the updated helper. An older approval still awaiting the independent notice can be cancelled through Valence before starting over. Existing configurations can supply the helper's share for a new authenticated release after the fingerprint is confirmed. Review historical share custody separately and rotate affected keys if earlier material may have been exposed.

The requester key is removed only after successful record verification and key installation. A recovered passkey by itself never creates or replaces a ledger key. The recovery log is readable from the account screen, and a named recoverer gains no standing access to ordinary records.

## Validation and limits

Core tests cover all three reconstruction pairs, duplicate/tampered shares, packet recipient and context binding, wrong-key refusal before Keychain installation, completed replacement-device recovery and strict decoding of a fixture emitted by the Valence PostgreSQL HTTP test. The native client also rejects role projections that expose the host share to a recoverer.

The checked-in app build normally has no independent channel token, so recovery configuration remains visibly unavailable. No delivery provider is connected, and no real-device recovery ceremony has been accepted. These are deployment and device gates for IOS-B20, not results implied by the local simulator and service tests.
