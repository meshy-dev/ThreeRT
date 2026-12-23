# How new content reaches an installed client

A client is installed once and stays for months. Publishers change a project's description, picture and package in
that time without telling anyone. This page is the contract for how those changes arrive, the same in the macOS,
iPhone, Android and Windows clients. [PROJECTS.md](PROJECTS.md) is what a publisher writes,
[HYBRID-PACKAGES.md](HYBRID-PACKAGES.md) is what an old client may assume about a new package, and
[DIAGNOSTICS.md](DIAGNOSTICS.md) is how to see how the two matched.

## Two kinds of file

| | Named by | Examples | Can change | Kept in |
| --- | --- | --- | --- | --- |
| **Listing** | Its address | `threert.json`, `poster`, `files.json` | At any time, at the same address | `listing/`, with the server's validators |
| **Content** | Its SHA-256 | Every file a `files.json` lists | Never. New bytes have a new name | `Blobs/` (Android `packages/blobs/`) |

A copy of a listing file can be old, so a client must ask. A content file cannot be, so a client never asks.
Everything below follows from that.

A picture inside the app is neither. It is for the first launch without a network, and any copy from the publisher
replaces it. A client must not treat it as the project's picture.

## Listing: show the last good copy, then ask

1. **Show** what is on disk at once. The library never waits for a network.
2. **Ask** with `If-None-Match` (or `If-Modified-Since`). An unchanged file is a 304 without a body.
3. **Check** that the bytes work here before they replace anything: JSON parses, a picture decodes. A sign-in page
   with status 200, half a file, an error or no network leaves the last good copy.
4. **Replace** it on disk and on screen.

The validator is stored with the SHA-256 of the bytes it came with. If the app stopped between writing the two, the
copy counts as missing. Otherwise a new validator could vouch for old bytes forever.

This is stale-while-revalidate, done by the app. An HTTP cache does not do it: it may answer without asking, the
system may empty it, and it accepts any response with status 200.

**When a client asks:** at launch, when someone comes back to the app, and on return from a game. Not more than once
in five minutes, which is also how long GitHub's raw file server caches. After a round in which nobody answered, again
after 30 seconds. Pulling the iPhone's library down asks now. A client never asks during a game.

`threert.json` replaces the whole listing. A field its author removed disappears from the library too.

## Packages: know about an update before Play

The same round asks for each project's `files.json`. Its SHA-256 identifies the package, not `version`: publishers may
keep a version number while files change. Android asks this only for installed projects.

| The published package | The library shows | Play |
| --- | --- | --- |
| Is the installed one | **Play** | Opens it |
| Is another one | **Update and play**, with the bytes it moves (Android: an **Update** badge) | Downloads what changed, then opens it. Offline, opens the installed copy |
| Cannot be opened by this client | Why, such as "needs a newer ThreeRT" (Android: when it is played) | Opens the installed copy |

A client does not download a package before someone presses Play. Packages are hundreds of megabytes, and a phone may be
on a metered network. A version beside an installed project is the installed package's.

Installing is unchanged: every file is checked against its digest, and the new `files.json` replaces the old one in one
step after all of them arrived ([update safety](HYBRID-PACKAGES.md#update-safety)).

## Files nothing uses any more

After an update, a removal and each round, a client deletes content files that no installed `files.json` and no bundled
title names.

- Files of the package that was just replaced or removed go at once.
- Other unnamed files go after seven days, so an interrupted download continues where it stopped.
- If any installed `files.json` cannot be read, nothing goes.
- Nothing goes during a download or a game.

## For publishers

- Replace a picture or a package at the same address. Clients see it within about five minutes of someone opening them.
- Serve `ETag` or `Last-Modified`. Without either, every round downloads the file again.
- Upload content files first and `files.json` last. A client that reads the new `files.json` early finds missing files
  and keeps the old package.
- Keep a poster under 16 MB. JPEG or PNG shows everywhere. WebP needs a codec that some Windows PCs do not have, and
  those keep the picture they had.

## Where it is

| | Rules (no UI, tested alone) | Used by | Test |
| --- | --- | --- | --- |
| macOS, iPhone | [Published.swift](../macos/ThreeRT/Published.swift) | [Library.swift](../macos/ThreeRT/Library.swift) | [content.swift](../macos/tests/content.swift), run by both builds |
| Windows | [Published.cs](../windows/app/Published.cs) | [Library.cs](../windows/app/Library.cs) | [PublishedTest.cs](../windows/tests/PublishedTest.cs) |
| Android | [Listing.java](../android/app/src/dev/threert/play/Listing.java) | [Projects.java](../android/app/src/dev/threert/play/Projects.java) | [ListingTest.java](../android/tests/ListingTest.java), run by `android/tests/jvm.sh` |

On macOS, iPhone and Windows the `THREERT_STATE` test file has `listing`: the SHA-256 of the picture each project
shows (`bundled` for the app's own), its installed and published package, and whether that is an update. A compatibility
report says it as **Published package**.

## Not covered

- **The Meshy Land titles.** Their list, covers and checked module plans ship inside the app, because each title is
  checked against that build. They change with an app release.
- **The app itself.** macOS updates through Sparkle and the iPhone through TestFlight. Windows and Android do not
  notice a new release: people download it from threert.dev.
