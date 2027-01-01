use std::{fs, path::Path};

use serde::{Deserialize, Serialize};

pub const MIN_WIDTH: u32 = 720;
pub const MIN_HEIGHT: u32 = 520;
pub const MAX_WIDTH: u32 = 16384;
pub const MAX_HEIGHT: u32 = 16384;
const MIN_VISIBLE: u32 = 80;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct WindowGeometry {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    #[serde(default)]
    pub maximized: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RestorePlan {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub maximized: bool,
}

pub fn load(path: &Path) -> Option<WindowGeometry> {
    let raw = fs::read_to_string(path).ok()?;
    let geom: WindowGeometry = serde_json::from_str(&raw).ok()?;
    if geom.width == 0 || geom.height == 0 {
        return None;
    }
    Some(geom)
}

pub fn save(path: &Path, geom: &WindowGeometry) {
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(json) = serde_json::to_string_pretty(geom) {
        let _ = fs::write(path, json);
    }
}

fn intersects(
    x: i32,
    y: i32,
    width: u32,
    height: u32,
    monitor: (i32, i32, u32, u32),
) -> bool {
    let (mx, my, mw, mh) = monitor;
    let left = x.max(mx) as i64;
    let top = y.max(my) as i64;
    let right = (x as i64 + width as i64).min(mx as i64 + mw as i64);
    let bottom = (y as i64 + height as i64).min(my as i64 + mh as i64);
    let overlap_w = right - left;
    let overlap_h = bottom - top;
    overlap_w >= MIN_VISIBLE as i64 && overlap_h >= MIN_VISIBLE as i64
}

/// Clamp the saved geometry to the current monitors. If the saved position is
/// no longer visible on any monitor (unplugged display, resolution change),
/// center the window on the primary monitor instead.
pub fn restore_geometry(
    geom: &WindowGeometry,
    monitors: &[(i32, i32, u32, u32)],
) -> Option<RestorePlan> {
    let max_w = monitors
        .iter()
        .map(|m| m.2)
        .max()
        .unwrap_or(MAX_WIDTH)
        .clamp(MIN_WIDTH, MAX_WIDTH);
    let max_h = monitors
        .iter()
        .map(|m| m.3)
        .max()
        .unwrap_or(MAX_HEIGHT)
        .clamp(MIN_HEIGHT, MAX_HEIGHT);
    let width = geom.width.clamp(MIN_WIDTH, max_w);
    let height = geom.height.clamp(MIN_HEIGHT, max_h);
    if monitors.is_empty() {
        return Some(RestorePlan {
            x: geom.x,
            y: geom.y,
            width,
            height,
            maximized: geom.maximized,
        });
    }
    if monitors
        .iter()
        .any(|m| intersects(geom.x, geom.y, width, height, *m))
    {
        return Some(RestorePlan {
            x: geom.x,
            y: geom.y,
            width,
            height,
            maximized: geom.maximized,
        });
    }
    let primary = monitors[0];
    let x = primary.0 + (primary.2 as i32 - width as i32) / 2;
    let y = primary.1 + (primary.3 as i32 - height as i32) / 2;
    Some(RestorePlan {
        x,
        y,
        width,
        height,
        maximized: geom.maximized,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const MONITORS: &[(i32, i32, u32, u32)] = &[(0, 0, 1920, 1080)];

    #[test]
    fn keeps_visible_geometry() {
        let geom = WindowGeometry {
            x: 120,
            y: 90,
            width: 1000,
            height: 700,
            maximized: false,
        };
        let plan = restore_geometry(&geom, MONITORS).unwrap();
        assert_eq!(plan.x, 120);
        assert_eq!(plan.y, 90);
        assert_eq!(plan.width, 1000);
        assert_eq!(plan.height, 700);
    }

    #[test]
    fn recenters_when_saved_position_is_offscreen() {
        let geom = WindowGeometry {
            x: 5000,
            y: 4000,
            width: 1000,
            height: 700,
            maximized: true,
        };
        let plan = restore_geometry(&geom, MONITORS).unwrap();
        assert_eq!(plan.x, (1920 - 1000) / 2);
        assert_eq!(plan.y, (1080 - 700) / 2);
        assert!(plan.maximized);
    }

    #[test]
    fn clamps_absurd_sizes_to_monitor_and_minimums() {
        let huge = WindowGeometry {
            x: 0,
            y: 0,
            width: 99999,
            height: 99999,
            maximized: false,
        };
        let plan = restore_geometry(&huge, MONITORS).unwrap();
        assert_eq!(plan.width, 1920);
        assert_eq!(plan.height, 1080);

        let tiny = WindowGeometry {
            x: 10,
            y: 10,
            width: 50,
            height: 20,
            maximized: false,
        };
        let plan = restore_geometry(&tiny, MONITORS).unwrap();
        assert_eq!(plan.width, MIN_WIDTH);
        assert_eq!(plan.height, MIN_HEIGHT);
    }

    #[test]
    fn roundtrips_through_disk() {
        let dir = std::env::temp_dir().join(format!("owlsend-window-test-{}", std::process::id()));
        let path = dir.join("window.json");
        let geom = WindowGeometry {
            x: -100,
            y: 40,
            width: 1280,
            height: 800,
            maximized: true,
        };
        save(&path, &geom);
        assert_eq!(load(&path), Some(geom));
        let _ = fs::remove_dir_all(&dir);
    }
}
