//! Transient status and on-demand music controls in the space below the GNOME clock.
use crate::{
    anim::{approach, lerp, smoothstep},
    app::{Cmd, Env},
    bt::Device,
    paint::{self, Card, H},
    smtc::Transport,
    theme::{self, W},
};
use eframe::egui::{self, Color32, Rect, TextureHandle};

const SILVER: Color32 = Color32::from_rgb(218, 218, 222);
const FADE: f64 = 0.18;

#[derive(PartialEq, Eq, Clone, Copy)]
enum Meter {
    Volume,
    DisplayVolume,
    Brightness,
}

impl Meter {
    fn track_left(self) -> f32 {
        if self == Self::Volume {
            42.
        } else {
            75.
        }
    }

    fn draw_labels(self, c: &Card, width: f32, y: f32, muted: bool, value: Option<u32>) {
        if self == Meter::Brightness {
            c.circle(22., y, 4., SILVER);
            for i in 0..8 {
                let (s, cos) = (i as f32 * std::f32::consts::FRAC_PI_4).sin_cos();
                c.seg(
                    (22. + cos * 6., y + s * 6.),
                    (22. + cos * 8., y + s * 8.),
                    1.4,
                    SILVER,
                );
            }
        } else {
            paint::speaker(c, 22., y, muted, SILVER);
        }

        if self != Self::Volume {
            let label = if self == Self::Brightness {
                "亮度"
            } else {
                "屏幕"
            };
            c.text(40., y + 4., label, 12., W::Regular, SILVER, H::Left);
        }
        let Some(value) = value else {
            c.centered_text(width - 16., y, "···", 14., W::Semibold, SILVER, H::Right);
            return;
        };
        let label = if muted {
            "静音".to_owned()
        } else {
            format!("{value}%")
        };
        c.text(
            width - 15.,
            y + 4.5,
            &label,
            12.5,
            W::Semibold,
            theme::WHITE,
            H::Right,
        );
    }
}

// A pending read uses a moving segment. Interpolate its two ends from the
// previous meter instead of overlaying two tracks as the panel changes width.
fn segment(value: Option<u32>, fill: f32, now: f64, track: f32) -> (f32, f32) {
    if value.is_some() {
        return (0., track * fill);
    }
    let start = (track - 34.) * ((now as f32 * 5.).sin() * 0.5 + 0.5);
    (start, start + 34.)
}

enum Hint {
    Headset(Device),
    Power {
        level: u8,
        connected: bool,
        at: f64,
    },
    Song {
        title: String,
        artist: String,
        cover: Option<TextureHandle>,
    },
    Level {
        kind: Meter,
        value: Option<u32>,
        muted: bool,
        fill: f32,
    },
}

impl Hint {
    fn size(&self) -> (f32, f32) {
        match self {
            Self::Song { .. } => (304.0, 58.0),
            Self::Headset(_) => (296., 56.),
            Self::Power { .. } => (254., 54.),
            Self::Level {
                kind: Meter::Volume,
                ..
            } => (230.0, 38.0),
            Self::Level { .. } => (268.0, 42.0),
        }
    }
    fn draw(
        &self,
        card: &Card,
        panel: Rect,
        now: f64,
        alpha: f32,
        offset: f32,
        from: Option<(&Hint, f32)>,
    ) {
        if alpha < 0.004 {
            return;
        }
        let (mut width, height) = self.size();
        if matches!(self, Self::Song { .. }) {
            width = panel.width().clamp(width, 380.);
        }
        // Keep the old cover and the trailing percentage inside the moving edges.
        let scale = (panel.width() / width)
            .min(panel.height() / height)
            .min(1.0);
        if scale < 0.45 {
            return;
        }
        let c = card
            .shifted(
                (panel.width() - width) * 0.5,
                (panel.height() - height) * 0.5 + offset,
            )
            .scaled(width * 0.5, height * 0.5, scale)
            .faded(alpha);
        let y = height * 0.5;
        match self {
            Self::Headset(device) => {
                crate::extras::device_icon(&c, device.kind, 15., 14., 28.);
                let name = c.fit(&device.name, 14., W::Semibold, 175.);
                c.text(55., 25., &name, 14., W::Semibold, theme::WHITE, H::Left);
                c.text(
                    55.,
                    42.,
                    "蓝牙已连接",
                    11.5,
                    W::Regular,
                    theme::GRAY,
                    H::Left,
                );
                if let Some(level) = device.battery {
                    c.text(
                        width - 16.,
                        y + 5.,
                        &format!("{level}%"),
                        14.,
                        W::Semibold,
                        SILVER,
                        H::Right,
                    );
                } else {
                    c.seg((width - 32., y), (width - 27., y + 5.), 1.8, SILVER);
                    c.seg((width - 27., y + 5.), (width - 18., y - 5.), 1.8, SILVER);
                }
            }
            Self::Power {
                level,
                connected,
                at,
            } => {
                let phase = (now - at) as f32;
                let amount = smoothstep(0., 0.65, phase) * (*level as f32 / 100.);
                c.stroke(16., y - 8., 31., 16., 4., 1.4, SILVER);
                c.fill(49., y - 3., 2., 6., 1., SILVER);
                if amount > 0.0 {
                    c.fill(19., y - 5., (25. * amount).max(1.), 10., 2., SILVER);
                }
                let label = if *connected {
                    "已接入电源"
                } else {
                    "使用电池供电"
                };
                c.text(63., y + 2., label, 13.5, W::Semibold, theme::WHITE, H::Left);
                c.text(
                    width - 16.,
                    y + 2.,
                    &format!("{level}%"),
                    13.5,
                    W::Semibold,
                    SILVER,
                    H::Right,
                );
                let track = width - 81.;
                c.fill(64., y + 11., track, 3., 1.5, theme::BTN);
                let length = amount * track;
                if length > 1. {
                    c.fill(64., y + 11., length, 3., 1.5, SILVER);
                }
                if *connected && length > 22. {
                    let sweep = (phase / 1.15).fract();
                    c.faded((sweep * std::f32::consts::PI).sin()).fill(
                        64. + sweep * (length - 20.),
                        y + 11.,
                        20.,
                        3.,
                        1.5,
                        theme::WHITE,
                    );
                }
            }
            Self::Song {
                title,
                artist,
                cover,
            } => {
                if let Some(texture) = cover {
                    let [w, h] = texture.size().map(|n| n as f32);
                    let uv = Rect::from_center_size(
                        egui::pos2(0.5, 0.5),
                        egui::vec2(w.min(h) / w, w.min(h) / h),
                    );
                    c.painter.add(
                        egui::epaint::RectShape::filled(
                            c.rect(12., 10., 38., 38.),
                            8. * c.s,
                            theme::WHITE,
                        )
                        .with_texture(texture.id(), uv),
                    );
                } else {
                    c.fill(12., 10., 38., 38., 8., theme::TRACK);
                    paint::note(&c, 31., 29., 20., SILVER);
                }
                let title = c.fit(title, 14., W::Semibold, 196.);
                c.text(
                    62.,
                    if artist.is_empty() { 34. } else { 26. },
                    &title,
                    14.,
                    W::Semibold,
                    theme::WHITE,
                    H::Left,
                );
                let artist = c.fit(artist, 11.5, W::Regular, 196.);
                c.text(62., 43., &artist, 11.5, W::Regular, theme::GRAY, H::Left);
                paint::playback_bars(
                    &c.faded(1. - smoothstep(305., 335., width)),
                    width - 25.,
                    y,
                    now,
                    true,
                    SILVER,
                );
            }
            Self::Level {
                kind,
                value,
                muted,
                fill,
            } => {
                let (mut x, mut width, mut y) = (kind.track_left(), width, y);
                let (mut start, mut end) = segment(*value, *fill, now, width - x - 60.);
                let mut surface = c;
                if let Some((
                    Self::Level {
                        kind: old,
                        value: old_value,
                        muted: old_muted,
                        fill: old_fill,
                    },
                    mix,
                )) = from
                {
                    width = panel.width();
                    y = panel.height() * 0.5;
                    surface = card.faded(alpha);
                    x = lerp(old.track_left(), x, mix);
                    let track = (width - x - 60.).max(34.);
                    let (a, b) = segment(*old_value, *old_fill, now, track);
                    let (c, d) = segment(*value, *fill, now, track);
                    start = lerp(a, c, mix);
                    end = lerp(b, d, mix);
                    if mix < 0.5 {
                        old.draw_labels(
                            &surface.faded(1. - 2. * mix),
                            width,
                            y,
                            *old_muted,
                            *old_value,
                        );
                    } else {
                        kind.draw_labels(&surface.faded(2. * mix - 1.), width, y, *muted, *value);
                    }
                } else {
                    kind.draw_labels(&surface, width, y, *muted, *value);
                }
                surface.fill(x, y - 2.5, (width - x - 60.).max(34.), 5., 2.5, theme::BTN);
                if end - start > 0.5 {
                    surface.fill(x + start, y - 2.5, (end - start).max(5.), 5., 2.5, SILVER);
                }
            }
        }
    }
}

#[derive(Default)]
pub(crate) struct Feedback {
    song: Option<(String, String)>,
    audio: Option<(u32, bool)>,
    power: Option<bool>,
    controls: bool,
    preview: bool,
    audio_hold: f64,
    display: Option<(String, u32, u32)>,
    brightness_pending: bool,
    current: Option<Hint>,
    outgoing: Option<Hint>,
    opening: Option<(Hint, f64)>,
    switched: f64,
    until: f64,
    animate_until: f64,
}

impl Feedback {
    fn replace(&mut self, hint: Hint, now: f64, duration: f64) {
        if !matches!(hint, Hint::Song { .. }) {
            self.controls = false;
            self.preview = false;
        }
        self.outgoing = self.current.replace(hint).filter(|_| now < self.until);
        self.switched = now;
        self.animate_until = now + 0.32;
        self.until = now + duration;
    }

    fn level(&mut self, kind: Meter, value: Option<u32>, muted: bool, now: f64) {
        let duration = if value.is_some() { 1.5 } else { 3.0 };
        // Repeated key presses update a single meter without restarting its entrance.
        let (fill, repeat) = match &self.current {
            Some(Hint::Level {
                kind: old, fill, ..
            }) => (*fill, *old == kind && now < self.until),
            _ => (0., false),
        };
        let next = Hint::Level {
            kind,
            value,
            muted,
            fill,
        };
        if repeat {
            self.current = Some(next);
            self.until = now + duration;
            self.animate_until = now + 0.32;
        } else {
            self.replace(next, now, duration);
        }
    }

    pub fn clear(&mut self) {
        self.controls = false;
        self.preview = false;
        self.current = None;
        self.outgoing = None;
    }

    pub fn expand(&mut self, now: f64) {
        if self.song_card(now) {
            self.opening = self.current.take().map(|hint| (hint, now));
        }
        self.clear();
    }

    pub fn draw_opening(&self, card: &Card, panel: Rect, now: f64) -> f32 {
        let Some((song, start)) = &self.opening else {
            return 1.;
        };
        let progress = smoothstep(0., 0.13, (now - start) as f32);
        song.draw(card, panel, now, 1. - progress, -10. * progress, None);
        progress
    }

    pub fn headset(&mut self, device: &Device, now: f64) {
        self.audio_hold = now + 0.95;
        self.replace(Hint::Headset(device.clone()), now, 3.2);
    }

    pub fn song_card(&self, now: f64) -> bool {
        matches!(self.current, Some(Hint::Song { .. })) && now < self.until
    }

    pub fn interactive(&self, now: f64) -> bool {
        self.controls && self.song_card(now)
    }

    // Moving down to the controls stops the clock's expansion timer. An
    // automatic track change retains its normal three-second lifetime.
    pub fn hover_song(
        &mut self,
        env: &Env,
        texture: Option<&TextureHandle>,
        preview: bool,
        over_card: bool,
    ) {
        let now = env.t;
        if preview
            && !self.song_card(now)
            && (!self.visible() || matches!(self.current, Some(Hint::Song { .. })))
        {
            self.replace(
                Hint::Song {
                    title: env.media.title.clone(),
                    artist: env.media.artist.clone(),
                    cover: texture.cloned(),
                },
                now,
                0.28,
            );
            self.preview = true;
        }
        self.controls = over_card && self.song_card(now) && env.media.is_music();
        if self.controls || (self.preview && preview) {
            self.until = self.until.max(now + 0.28);
        }
    }

    pub fn draw_controls(&self, c: &Card, panel: Rect, env: &Env, cmds: &mut Vec<Cmd>) {
        if !self.interactive(env.t) {
            return;
        }
        let width = panel.width();
        let alpha = smoothstep(342., 375., width);
        if alpha < 0.01 {
            return;
        }
        let c = c.faded(alpha);
        let y = panel.height() / 2.;
        for (i, action) in [Transport::Prev, Transport::Toggle, Transport::Next]
            .into_iter()
            .enumerate()
        {
            let x = width - 94. + 36. * i as f32;
            let response = c.hit(x - 17., y - 18., 34., 36., ("clock-transport", i));
            let (hover, press) = c.hover_t(&response);
            let button = c.scaled(x, y, 1. - press * 0.1);
            if i == 1 || hover > 0.01 {
                button.circle(
                    x,
                    y,
                    15.,
                    Color32::from_white_alpha(
                        ((if i == 1 { 32. } else { 0. }) + hover * 36.) as u8,
                    ),
                );
            }
            if i == 1 {
                paint::play_pause(
                    &button,
                    x,
                    y,
                    13.,
                    if env.media.playing { 1. } else { 0. },
                    theme::WHITE,
                );
            } else {
                paint::skip(&button, x, y, if i == 0 { -1. } else { 1. }, SILVER);
            }
            if response.clicked() && env.media.is_music() {
                cmds.push(Cmd::Media(action));
            }
        }
    }

    // Keep sampling while hidden or expanded. Never replay stale events on return.
    pub fn observe(&mut self, env: &Env, cover: Option<&TextureHandle>, enabled: bool, dt: f32) {
        let now = env.t;
        if self
            .opening
            .as_ref()
            .is_some_and(|(_, start)| now - start > 0.14)
        {
            self.opening = None;
        }
        if !enabled {
            self.clear();
        }
        if now - self.switched >= FADE {
            self.outgoing = None;
        }
        let media = &env.media;
        if media.is_music() && (media.playing || self.song_card(now)) {
            if !self
                .song
                .as_ref()
                .is_some_and(|(t, a)| *t == media.title && *a == media.artist)
            {
                let previous = self
                    .song
                    .replace((media.title.clone(), media.artist.clone()));
                if enabled && (previous.is_some() || self.song_card(now)) {
                    self.preview = false;
                    self.replace(
                        Hint::Song {
                            title: media.title.clone(),
                            artist: media.artist.clone(),
                            cover: cover.cloned(),
                        },
                        now,
                        3.,
                    );
                }
            } else if let Some(Hint::Song { cover: art, .. }) = &mut self.current {
                if cover.is_some() {
                    *art = cover.cloned();
                }
            }
        }
        if let Some(d) = env.display.as_ref().filter(|d| d.available) {
            if let Some((name, brightness, volume)) = &self.display {
                if enabled && name == &d.name {
                    let showing_brightness = matches!(
                        self.current,
                        Some(Hint::Level {
                            kind: Meter::Brightness,
                            ..
                        })
                    ) && now < self.until;
                    let waiting = matches!(self.current, Some(Hint::Level { value: None, .. }));
                    if *brightness != d.brightness
                        || (waiting && !d.brightness_pending && showing_brightness)
                    {
                        self.level(Meter::Brightness, Some(d.brightness), false, now);
                    } else if d.brightness_pending
                        && !self.brightness_pending
                        && !showing_brightness
                    {
                        self.level(Meter::Brightness, None, false, now);
                    } else if *volume != d.volume {
                        self.level(Meter::DisplayVolume, Some(d.volume), false, now);
                    }
                }
            }
            self.brightness_pending = d.brightness_pending;
            if let Some((name, b, v)) = &mut self.display {
                if *name != d.name {
                    name.clone_from(&d.name);
                }
                (*b, *v) = (d.brightness, d.volume);
            } else {
                self.display = Some((d.name.clone(), d.brightness, d.volume));
            }
        } else {
            self.display = None;
            self.brightness_pending = false;
            if matches!(self.current, Some(Hint::Level { value: None, .. })) {
                self.until = self.until.min(now);
            }
        }
        if let Some(audio) = env.volume {
            if self.audio.replace(audio).is_some_and(|prev| prev != audio)
                && enabled
                && now >= self.audio_hold
            {
                self.level(Meter::Volume, Some(audio.0), audio.1, now);
            }
        }
        if let Some(level) = env.battery {
            if self
                .power
                .replace(env.charging)
                .is_some_and(|old| old != env.charging)
                && enabled
            {
                self.replace(
                    Hint::Power {
                        level,
                        connected: env.charging,
                        at: now,
                    },
                    now,
                    2.6,
                );
            }
        }
        if let Some(Hint::Headset(current)) = &mut self.current {
            if let Some(d) = env.bt.iter().find(|d| d.id == current.id) {
                current.battery = d.battery.or(current.battery);
            } else if env.bt_ready {
                self.until = self.until.min(now);
            }
        }
        if let Some(Hint::Level {
            fill,
            muted,
            value: Some(value),
            ..
        }) = &mut self.current
        {
            *fill = approach(
                *fill,
                if *muted { 0. } else { *value as f32 / 100. },
                22.,
                dt,
            );
        }
    }

    pub fn animating(&self, now: f64) -> bool {
        self.visible()
            && (now < self.animate_until
                || (now < self.until
                    && matches!(
                        self.current,
                        Some(Hint::Level { value: None, .. } | Hint::Power { .. })
                    )))
    }
    pub fn visible(&self) -> bool {
        self.current.is_some()
    }
    pub fn target(&self, now: f64) -> Option<(f32, f32)> {
        if self.interactive(now) {
            return Some((380., 58.));
        }
        self.current
            .as_ref()
            .filter(|_| now < self.until)
            .map(Hint::size)
    }
    pub fn draw(&self, c: &Card, panel: Rect, now: f64) {
        let Some(current) = self.current.as_ref() else {
            return;
        };
        let mix = smoothstep(0., FADE as f32, (now - self.switched) as f32);
        let alpha = smoothstep(0.35, 0.88, panel.height() / current.size().1)
            * (1. - smoothstep(0., 0.14, (now - self.until) as f32));
        if let Some(old) = &self.outgoing {
            if matches!((old, current), (Hint::Level { .. }, Hint::Level { .. })) {
                current.draw(c, panel, now, alpha, 0., Some((old, mix)));
                return;
            }
            old.draw(c, panel, now, 1. - mix, -6. * mix, None);
        }
        current.draw(c, panel, now, alpha * mix, -6. * (1. - mix), None);
    }
}
