# wgpu 31.0.1 and wgpu-core 31.0.1, patched for ThreeRT

These are wgpu 31.0.1 (`third_party/wgpu`), wgpu-core 31.0.1 (this directory) and wgpu-hal 31.0.1 (`third_party/wgpu-hal`)
from crates.io (MIT OR Apache-2.0, the licenses beside each) with two changes:
1. **a TLAS build writes only the instances that changed since the last one** (below);
2. **display-compositor timed presentation** (`src/present.rs` `Surface::present_after`, `Queue::present_after` and
   `Surface::supports_timed_present`; see `../wgpu-hal/PATCH.md`).

`renderer/Cargo.toml` uses them through `[patch.crates-io]`.

## Why

A live view that streams a world adds and removes instances every frame (a city's cells, their kit pieces as
instances: docs/RUNTIME.md "Streaming"). Every commit builds the TLAS, and upstream's build is linear in the
instances on the CPU, whatever changed:

- `wgpu` hands wgpu-core every instance slot (`Tlas::instances`, empty ones too);
- wgpu-core checks each one, serialises it into the build's staging bytes and copies all of them to the TLAS's
  instance buffer.

(Until 31 there was a third: a TLAS's dependencies were one entry per instance, and every command buffer that used
the TLAS validated and marked resident that list entry by entry. 31 lists each BLAS once, as this patch did.)

With 470,000 instances (TokyoRT's streamed Shinjuku, its windows as kit instances) the build took 14.6 ms of a
commit and the frames paid for the list again. `Tlas::lowest_unmodified` was meant for this, but it records only how
far up a slot was touched, nothing uses it, and its comment says as much.

## What

- **wgpu** (`src/api/tlas.rs`, `src/api/device.rs`, `src/backend/wgpu_core.rs`): a `Tlas` keeps the ranges of
  slots touched since its last build (`dirty`, behind a mutex: a build reads it through `&Tlas`). Every mutable
  accessor (`index_mut`, `get_mut_single`, `get_mut_slice`, both `IndexMut`s) adds to it; a new TLAS starts with all
  of its slots dirty. A build hands wgpu-core those slots alone, as sorted ranges (a few slots apart or closer merged),
  with how many slots the TLAS has (`total`), and empties the list. (One range from the lowest touched slot to the
  highest, the first version, wrote 340,000 of a streamed city's 575,000 slots at the 90th percentile: its changes fall
  in free slots all over.)
- **wgpu-core** (`src/ray_tracing.rs`, `src/resource.rs`, `src/device/ray_tracing.rs`, `src/command/ray_tracing.rs`,
  `src/lock/rank.rs`, `src/device/trace/record.rs`): `TlasPackage` / `OwnedTlasPackage` carry `ranges` and `total`. A
  TLAS keeps its slots between builds (`resource::TlasSlots`: each slot's BLAS and intersection index; each BLAS once
  with how many slots name it; each pair of intersection index and kind of geometry once with how many slots name it,
  which is what 31 checks a ray tracing pipeline's hit groups against). A build:
  - serialises the changed slots alone and copies each run of them to its place in the TLAS's instance buffer (the
    slots keep their positions: upstream packs the present instances together, so one removed moved all after it);
  - writes an empty slot as a copy of the TLAS's first BLAS (`TlasSlots::null`, held for the TLAS's life) with mask 0,
    scaled to a point (1e-6 of its size) where the instance that gave it stood (`TlasSlots::null_at`): never hit, and
    an instance as any other to the build. (It was a zero transform until 2026-11-27. Among such instances Metal's
    structure lost a scene's only wall to every ray, and a ray from the world origin its hits: a scene with room
    for edits has a thousand empty slots.) The slots left empty before the first BLAS came are written so when it
    comes (the builds until then take no instance);
  - builds over all `total` slots, from the instance buffer as it now is;
  - gives the TLAS its BLASes once each as its dependencies, and its highest intersection index and the kinds of
    geometry its intersection indices name, all from the slots it keeps (an empty slot is never hit and is not among
    them).

The validation upstream does per instance is done for the changed ones (custom data, flags, intersection index, vertex
return), and the count against `max_instances` for `total`. An error names the slot, where upstream's names the
instance's place in the package.

## Measured

TokyoRT's day tour (90 s of fast flight over Shinjuku, streaming all the way; M3 Max; means after the first 20 s):

| | commit | of which the TLAS | CPU a frame | interval p50 / p95 |
|---|---|---|---|---|
| merged cells, upstream | 13.7 ms | 6.5 ms | 28.1 ms | 23.7 / 55.1 ms |
| merged cells, patched | 6.5 ms | 1.4 ms | 20.4 ms | 20.3 / 38.4 ms |
| kit instances (470 k), upstream | 18.9 ms | 14.6 ms | 33.6 ms | 34.0 / 69.8 ms |
| kit instances (470 k), patched | 4.9 ms | 2.4 ms | 16.4 ms | 16.7 / 43.3 ms |

(Measured with 30.0.1.) The in-place tests add, move, hide and remove instances and compare with the scene rebuilt.

## Updating wgpu

Take the new release's three crates, apply the changes above, and keep these files: a three-way merge of the release
these were made from, these, and the new release. Upstream may grow partial TLAS updates of its own (the comments on
`Tlas::get_mut_slice` expect them): then this patch can go.

From 30.0.1 to 31.0.1 the merge left by hand: the build's loop (`src/command/ray_tracing.rs`: 31 has instance flags,
intersection indices and the record of geometry kinds, and serialises into the staging bytes in place); the present
path (`src/present.rs`: 31's surfaces are `Arc`s, not ids, and a present takes damage rectangles, which the timed one
passes on); the slots' lock's place among the ranks (`src/lock/rank.rs`: wherever a BLAS's compaction state may be
taken); and in wgpu-hal the present's signature and the display-timing extension, which 31 enables wherever the adapter
has it (its feature is gone).
