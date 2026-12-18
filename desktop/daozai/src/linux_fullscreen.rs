//! Query EWMH off the rendering thread. Focus alone misses a video that stays
//! fullscreen on the other monitor when the user switches to another app.
use std::{
    sync::mpsc::{self, Receiver},
    time::Duration,
};
use x11rb::{
    connection::Connection,
    protocol::xproto::{AtomEnum, ConnectionExt, MapState, Window},
    rust_connection::RustConnection,
};

x11rb::atom_manager! {
    Atoms: AtomCookies {
        _NET_CLIENT_LIST_STACKING,
        _NET_WM_STATE,
        _NET_WM_STATE_FULLSCREEN,
        _NET_WM_STATE_HIDDEN,
    }
}

fn overlaps(origin: (i16, i16), size: (u16, u16), point: (i32, i32)) -> bool {
    let (x, y) = (i32::from(origin.0), i32::from(origin.1));
    (x..x + i32::from(size.0)).contains(&point.0) && (y..y + i32::from(size.1)).contains(&point.1)
}

fn covered(conn: &RustConnection, atoms: &Atoms, root: Window, island: Window) -> Option<bool> {
    let pos = conn
        .translate_coordinates(island, root, 0, 0)
        .ok()?
        .reply()
        .ok()?;
    let geo = conn.get_geometry(island).ok()?.reply().ok()?;
    let center = (
        i32::from(pos.dst_x) + i32::from(geo.width) / 2,
        i32::from(pos.dst_y) + 1,
    );
    let clients = conn
        .get_property(
            false,
            root,
            atoms._NET_CLIENT_LIST_STACKING,
            AtomEnum::WINDOW,
            0,
            4096,
        )
        .ok()?
        .reply()
        .ok()?;
    let pending: Vec<_> = clients
        .value32()?
        .filter(|w| *w != island)
        .filter_map(|w| {
            Some((
                w,
                conn.get_property(false, w, atoms._NET_WM_STATE, AtomEnum::ATOM, 0, 64)
                    .ok()?,
            ))
        })
        .collect();
    for (w, cookie) in pending.into_iter().rev() {
        // Clients may disappear between the list and the individual replies.
        let Ok(reply) = cookie.reply() else { continue };
        let Some(states) = reply.value32() else {
            continue;
        };
        let states: Vec<_> = states.collect();
        if !states.contains(&atoms._NET_WM_STATE_FULLSCREEN)
            || states.contains(&atoms._NET_WM_STATE_HIDDEN)
        {
            continue;
        }
        let Ok(attrs) = conn.get_window_attributes(w).ok()?.reply() else {
            continue;
        };
        if attrs.map_state != MapState::VIEWABLE {
            continue;
        }
        let Ok(geo) = conn.get_geometry(w).ok()?.reply() else {
            continue;
        };
        let Ok(pos) = conn.translate_coordinates(w, root, 0, 0).ok()?.reply() else {
            continue;
        };
        if overlaps((pos.dst_x, pos.dst_y), (geo.width, geo.height), center) {
            return Some(true);
        }
    }
    Some(false)
}

pub fn watch(island: Window) -> Receiver<bool> {
    let (tx, rx) = mpsc::sync_channel(1);
    std::thread::spawn(move || {
        let Ok((conn, screen)) = x11rb::connect(None) else {
            return;
        };
        let root = conn.setup().roots[screen].root;
        let Some(atoms) = Atoms::new(&conn).ok().and_then(|c| c.reply().ok()) else {
            return;
        };
        loop {
            let hidden = covered(&conn, &atoms, root, island).unwrap_or(false);
            if tx.send(hidden).is_err() {
                break;
            }
            std::thread::sleep(Duration::from_millis(220));
        }
    });
    rx
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_hide_on_the_covered_monitor() {
        assert!(overlaps((0, 0), (3840, 2160), (1920, 65)));
        assert!(!overlaps((0, 0), (3840, 2160), (3840, 65)));
        assert!(overlaps((3840, 160), (3200, 1800), (5440, 161)));
        assert!(!overlaps((3840, 160), (3200, 1800), (1920, 65)));
        assert!(overlaps((-1920, -200), (1920, 1080), (-960, -168)));
    }
}
