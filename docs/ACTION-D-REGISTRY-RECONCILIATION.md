# Action D — npm Registry Reconciliation Record

**Status:** Investigation only. **No publish, no dist-tag mutation, no version
change was performed.** This file is evidence gathered for G1-REVIEW-02 Action D.

**Collected:** 2026-11-30 (from a network-enabled session; `npm view` succeeded).

## Published registry state (`svger-cli`)

### dist-tags (preserved — not modified)
```json
{ "latest": "4.1.0" }
```
Only `latest` exists. There are **no** `next`/`beta`/`canary`/etc. dist-tags to
preserve or reconcile. No dist-tag action is required.

### Version history (all published versions)
1.0.3 – 1.0.8, 2.0.0 – 2.0.8, 3.0.0, 3.1.0, 3.1.1, 4.0.0 – 4.0.9, **4.1.0**.

### Publication timestamps (most recent)
| version | published (UTC) |
|---------|-----------------|
| 4.0.7 | 2026-05-07T13:33:48.451Z |
| 4.0.8 | 2026-05-20T07:13:59.289Z |
| 4.0.9 | 2026-07-24T06:44:14.484Z |
| **4.1.0** | **2026-10-22T07:20:57.911Z** |

### 4.1.0 integrity metadata
- `shasum`: `7250bd871d8f4b59894a28ff968b4debf9f9c602`
- `integrity`: `sha512-ZkLLqH3ZdiAt9WcmIrKoNOYyX6fDbKDeR38d1yOs4Hb1HpbTxYTd3BmPAnKXe6x09Ijyto5vx3/bad4l/8gOUQ==`
- `fileCount`: 148, `unpackedSize`: 986032
- `tarball`: https://registry.npmjs.org/svger-cli/-/svger-cli-4.1.0.tgz
- npm provenance signatures present (2 sigs, keyid `SHA256:DhQ8wR5APBvFHLF/+Tc+AYvPOdTpcIDqOhxsBHRwC7U`)

### Repository field
`git+https://github.com/faezemohades/svger-cli.git` (directory `.`).

## Determination: is 4.1.0 published?

**Yes.** `svger-cli@4.1.0` is published and carries the `latest` dist-tag
(published 2026-10-22T07:20:57.911Z). The local `package.json` version is also
`4.1.0`.

## Reconciliation observations for the release gate

1. The registry `4.1.0` predates this corrective work (published 2026-10-22;
   this branch is cut from `origin/main` at 2026-11-30). The corrective fixes on
   this branch are **not** in the published `4.1.0` tarball; re-publishing is out
   of scope for this program gate and must not occur without explicit release
   authorization.
2. No git tag `v4.1.0` exists locally or on `origin`, so the published `4.1.0`
   cannot be directly correlated to a tracked tag. (Tags present locally only
   back to `v4.0.4`/`v4.0.6`; `git ls-remote` shows no `v4.x` tags at all, i.e.
   tags are not pushed.)
3. Because 4.1.0 is already public, any future corrective release would require
   a **new** version (e.g. 4.1.1), not a re-tag of 4.1.0. This decision belongs
   to the release authority; it is recorded here, not acted upon.
4. The `latest` dist-tag must be preserved at `4.1.0` until an authorized release
   explicitly moves it.

## Compliance notes

- No `npm publish`, `npm dist-tag add/rm`, or `npm version` command was run.
- `package.json`/`package-lock.json` version fields were not changed.
- This record is evidence only.
