# Capas de la plataforma: estado por capa

Tarjetas para la hackathon, en la idea del lobby multijuego. Estado según `main` a 2026-12-17 (`45bf1bd`). Las tarjetas ADW de origen están en `labs/vibe-arena` de `adw-canvas` (cinco capas); esta tabla es su versión en Markdown.

| Capa | Qué hace | Estado real | Fuente |
|---|---|---|---|
| Entrada desde Twitch y Kick | `!join` abre el lobby con código; prefijo de comandos configurable (por defecto `!`, nunca `/`) | Implementado en `main`; prefijo configurable en `main` (#24) | `main` (#24) |
| Lobby y catálogo | El streamer elige el juego; catálogo con créditos por rol | Catálogo en `templates/README.md` (marble-race, chat-trivia, chat-vs-streamer, chess-simul, community-grove, claw-crowd); kakIO con reglas pendientes | `main` |
| Juego en vivo (VM3) | Una VM3 por sesión, en CreateOS; el streamer la crea, pausa y borra desde Vibe Togueter; nunca se crea sola | **Fusionado en `main`** (#24, 466113a; modo C en #26, 45bf1bd). Pendiente: pausa que pause la VM real y prueba con CreateOS real | `main` |
| Modo vibe opcional (VM1/VM2) | El streamer decide si se vibe-codea. VM1 construye sin red salvo broker; VM2 revisa adversarialmente sin red y se resetea antes de cada reprueba | Diseño documentado en `docs/ROADMAP.md`; sin fusionar como capa propia | `docs/ROADMAP.md` |
| Arena Guard y aprobación | El streamer aprueba el hash exacto antes de publicar | Documentado en `docs/ROADMAP.md`; implementación pendiente | `docs/ROADMAP.md` |
| Creadores y economía | Crédito por rol en cada partida; fondo comunitario y ledger; claves en bóveda | Documentado; sin pagos reales | `docs/ROADMAP.md` |
| Pinturillo | Juego de dibujo; puede ser el juego de VM3 si el streamer lo elige | Idea; sin rama propia | `labs/vibe-arena` |

Notas:
- Los viewers sólo proponen; el streamer decide qué juego corre en la VM y qué se vibe-codea.
- Tetris99-rs queda como **pendiente de decisión (marca)**.
- kakIO: juego de cartas propio contra rivales con IA. El resumen de reglas está en `lobby-multijuego.md`; quedan pendientes el farol (`challenge_liar`, documentado sin código) y el límite de mazos (4 mazos = 212 cartas, máximo 200).
