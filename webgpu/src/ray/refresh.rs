//! A tree that is updated in place keeps the grouping of its last build. Once its triangles have moved
//! away from one another its boxes overlap, and every ray has more of them to test. How far that has gone
//! is hard to tell from outside, so every tree is built again after a number of updates.
use std::cmp::Reverse;

/// With twice as many, rays in a swarm or in a sheet that crumples cost more than building in every frame.
pub(super) const UPDATES: u32 = 16;
/// The triangles of a skin stay beside each other in any pose, and a figure's build takes an Adreno 740 5 ms.
pub(super) const POSES: u32 = 8 * UPDATES;

/// Which trees to build although an update would do. Each comes with its updates since its last build, the
/// one of this frame included (none if it is built anyway), how many it may have, and its triangles. Meshes
/// that were made together are due together, so the oldest go first and a frame takes its share of them, or one
/// that is larger.
pub(super) fn due(trees: &[(u32, u32, u64)]) -> Vec<usize> {
    let mut old: Vec<usize> = (0..trees.len())
        .filter(|&i| trees[i].0 >= trees[i].1)
        .collect();
    old.sort_by_key(|&i| Reverse(trees[i].0 - trees[i].1));
    let updated = trees.iter().filter(|tree| tree.0 > 0);
    let share = updated.map(|tree| tree.2 as f64 / f64::from(tree.1)).sum::<f64>() as u64;
    let mut taken = 0;
    old.into_iter()
        .take_while(|&i| {
            let room = taken == 0 || taken < share;
            taken += trees[i].2;
            room
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The trees built in each frame, for meshes that all move in every frame.
    fn play(triangles: &[u64], frames: usize) -> Vec<Vec<usize>> {
        let all: Vec<_> = triangles.iter().map(|&n| (UPDATES, n)).collect();
        play_each(&all, frames)
    }

    fn play_each(triangles: &[(u32, u64)], frames: usize) -> Vec<Vec<usize>> {
        let mut updates = vec![0; triangles.len()];
        (0..frames)
            .map(|_| {
                updates.iter_mut().for_each(|n| *n += 1);
                let trees: Vec<_> = updates
                    .iter()
                    .copied()
                    .zip(triangles.iter().copied())
                    .map(|(n, (most, triangles))| (n, most, triangles))
                    .collect();
                let built = due(&trees);
                built.iter().for_each(|&i| updates[i] = 0);
                built
            })
            .collect()
    }

    #[test]
    fn a_mesh_alone_is_built_after_a_fixed_number_of_updates() {
        let built: Vec<usize> = play(&[500_000], 64).iter().map(Vec::len).collect();
        assert!(
            built
                .iter()
                .enumerate()
                .all(|(frame, &n)| n == usize::from(frame % 16 == 15))
        );
    }

    #[test]
    fn meshes_made_together_take_turns() {
        let frames = play(&[1000; 48], 160);
        assert!(frames[..15].iter().all(Vec::is_empty));
        assert!(frames[15..].iter().all(|built| built.len() <= 3));
        for mesh in 0..48 {
            let turns: Vec<usize> = (0..160).filter(|&f| frames[f].contains(&mesh)).collect();
            assert!(
                turns[0] < 31 && turns.windows(2).all(|t| t[1] - t[0] == 16),
                "{mesh}: {turns:?}"
            );
        }
    }

    #[test]
    fn neither_large_nor_small_meshes_wait_for_ever() {
        let mut triangles = vec![200; 100];
        triangles.extend([400_000, 300_000]);
        let frames = play(&triangles, 200);
        for mesh in 0..triangles.len() {
            let turns: Vec<usize> = (0..200).filter(|&f| frames[f].contains(&mesh)).collect();
            assert!(
                turns[0] < 32 && turns.windows(2).all(|t| t[1] - t[0] <= 32),
                "{mesh}: {turns:?}"
            );
        }
        let large = |built: &Vec<usize>| built.iter().filter(|&&i| i >= 100).count();
        assert!(frames.iter().all(|built| large(built) <= 1));
    }

    #[test]
    fn nothing_is_due_without_updates() {
        assert!(due(&[]).is_empty());
        assert!(due(&[(15, 16, 10), (1, 16, 10)]).is_empty());
        assert_eq!(due(&[(16, 16, 0), (20, 16, 0)]), [1, 0]);
    }

    #[test]
    fn a_figure_keeps_its_tree_for_longer_and_one_is_built_at_a_time() {
        let frames = play_each(&[[(POSES, 20_000); 6].as_slice(), &[(UPDATES, 500)]].concat(), 512);
        for mesh in 0..7 {
            let turns = frames.iter().filter(|built| built.contains(&mesh)).count();
            assert!(if mesh < 6 { (3..=4).contains(&turns) } else { turns > 25 }, "{mesh}: {turns}");
        }
        assert!(frames.iter().all(|built| built.iter().filter(|&&i| i < 6).count() <= 1));
    }
}
