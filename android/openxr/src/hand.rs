// XR_EXT_hand_tracking joint order, packed as LOCAL x, y, z, radius.
pub type Skeleton = [f32; 26 * 4];

pub fn pinch(data: &Skeleton, held: bool) -> bool {
    let thumb = &data[5 * 4..6 * 4];
    let index = &data[10 * 4..11 * 4];
    if thumb[3] <= 0.0 || index[3] <= 0.0 {
        return false;
    }
    let gap = (thumb[0] - index[0])
        .hypot(thumb[1] - index[1])
        .hypot(thumb[2] - index[2]);
    gap < if held { 0.042 } else { 0.029 }
}

#[test]
fn tips_without_wrist_and_hysteresis() {
    let mut data = [0.; 104];
    data[23] = 0.008;
    data[43] = 0.008;
    data[40] = 0.025;
    assert!(pinch(&data, false));
    data[40] = 0.035;
    assert!(pinch(&data, true));
    assert!(!pinch(&data, false));
    data[42] = 0.03;
    assert!(!pinch(&data, true));
}

#[test]
fn lost_tip_releases_selection() {
    let mut data = [0.; 104];
    data[43] = 0.008;
    assert!(!pinch(&data, true));
    data[23] = 0.008;
    data[43] = 0.;
    assert!(!pinch(&data, true));
}
