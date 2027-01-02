use crate::Result;
use openxr as xr;

use crate::hand::{Skeleton, pinch};
pub struct Input {
    pub joints: [Option<Skeleton>; 2],
    pub pressed: [bool; 2],
    reported_error: [bool; 2],
    set: xr::ActionSet,
    paths: [xr::Path; 2],
    spaces: [xr::Space; 2],
    fire: xr::Action<bool>,
    trackers: [Option<xr::HandTracker>; 2],
    pinched: [bool; 2],
}
type Session = xr::Session<xr::Vulkan>;
impl Input {
    pub fn new(instance: &xr::Instance, session: &Session, hands: bool) -> Result<Self> {
        let set = instance.create_action_set("interaction", "XR interaction", 0)?;
        let paths = [
            instance.string_to_path("/user/hand/left")?,
            instance.string_to_path("/user/hand/right")?,
        ];
        let aim = set.create_action::<xr::Posef>("aim", "Aim", &paths)?;
        let fire = set.create_action::<bool>("fire", "Fire", &paths)?;
        for (profile, button) in [
            ("khr/simple_controller", "select/click"),
            ("bytedance/pico4_controller", "trigger/value"),
            ("oculus/touch_controller", "trigger/value"),
        ] {
            let mut bindings = Vec::new();
            for side in ["left", "right"] {
                let path = |suffix: &str| {
                    instance.string_to_path(&format!("/user/hand/{side}/input/{suffix}"))
                };
                bindings.push(xr::Binding::new(&aim, path("aim/pose")?));
                bindings.push(xr::Binding::new(&fire, path(button)?));
            }
            let profile_path =
                instance.string_to_path(&format!("/interaction_profiles/{profile}"))?;
            if let Err(e) = instance.suggest_interaction_profile_bindings(profile_path, &bindings) {
                crate::log(&format!("Skipping {profile}: {e}"));
            }
        }
        session.attach_action_sets(&[&set])?;
        let make = |p| aim.create_space(session.clone(), p, xr::Posef::IDENTITY);
        let spaces = [make(paths[0])?, make(paths[1])?];
        crate::log(&format!("XR_EXT_hand_tracking enabled={hands}"));
        let trackers = [xr::Hand::LEFT, xr::Hand::RIGHT].map(|h| {
            if hands {
                session
                    .create_hand_tracker(h)
                    .map_err(|e| crate::log(&format!("Hand tracker {h:?}: {e}")))
                    .ok()
            } else {
                None
            }
        });
        Ok(Self {
            joints: [None; 2],
            pressed: [false; 2],
            reported_error: [false; 2],
            set,
            paths,
            spaces,
            fire,
            trackers,
            pinched: [false; 2],
        })
    }
    pub fn clear(&mut self) {
        self.pressed = [false; 2];
        self.joints = [None; 2];
        self.pinched = [false; 2];
    }
    pub fn sample(
        &mut self,
        session: &Session,
        base: &xr::Space,
        time: xr::Time,
    ) -> [Option<[f32; 7]>; 2] {
        // Joint location is independent of controller action synchronization.
        let synced = session.sync_actions(&[(&self.set).into()]).is_ok();
        self.joints = [None; 2];
        std::array::from_fn(|i| {
            let pos = xr::SpaceLocationFlags::POSITION_VALID;
            let button = synced
                && self
                    .fire
                    .state(session, self.paths[i])
                    .is_ok_and(|v| v.is_active && v.current_state);
            self.pressed[i] = button;
            if let Some(h) = &self.trackers[i] {
                match base.locate_hand_joints(h, time) {
                    Ok(Some(j)) => {
                        let mut data = [0.; 104];
                        for (k, joint) in j.iter().enumerate() {
                            let p = joint.pose.position;
                            if joint.location_flags.contains(pos)
                                && [p.x, p.y, p.z].iter().all(|n| n.is_finite())
                            {
                                let r = if joint.radius.is_finite() && joint.radius > 0. {
                                    joint.radius
                                } else {
                                    0.008
                                };
                                data[k * 4..k * 4 + 4].copy_from_slice(&[p.x, p.y, p.z, r]);
                            }
                        }
                        if data.chunks_exact(4).any(|v| v[3] > 0.) {
                            self.joints[i] = Some(data);
                        }
                        self.pinched[i] = pinch(&data, self.pinched[i]);
                        self.pressed[i] |= self.pinched[i];
                        if data[1 * 4 + 3] > 0. && data[7 * 4 + 3] > 0. {
                            let p = j[7].pose.position;
                            let a = j[1].pose.position;
                            return Some([
                                p.x,
                                p.y,
                                p.z,
                                p.x - a.x,
                                p.y - a.y,
                                p.z - a.z,
                                self.pressed[i] as u8 as f32,
                            ]);
                        }
                    }
                    result => {
                        self.pinched[i] = false;
                        if let Err(error) = result {
                            if !self.reported_error[i] {
                                crate::log(&format!("Hand {i} locate: {error}"));
                                self.reported_error[i] = true;
                            }
                        }
                    }
                }
            }
            if !synced {
                return None;
            }
            let loc = self.spaces[i].locate(base, time).ok()?;
            if !loc
                .location_flags
                .contains(pos | xr::SpaceLocationFlags::ORIENTATION_VALID)
            {
                return None;
            }
            let p = loc.pose.position;
            let q = loc.pose.orientation;
            let down = self.pressed[i];
            Some([
                p.x,
                p.y,
                p.z,
                -2. * (q.x * q.z + q.w * q.y),
                2. * (q.w * q.x - q.y * q.z),
                2. * (q.x * q.x + q.y * q.y) - 1.,
                down as u8 as f32,
            ])
        })
    }
}
