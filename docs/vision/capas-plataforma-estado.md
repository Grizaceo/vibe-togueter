# Capas de la plataforma: estado por capa

Tarjetas para la hackathon, actualizadas a la idea del lobby multijuego. Estado según los repos a 2026-12-15. Las tarjetas originales de ADW están en `labs/vibe-arena` de `adw-canvas` (cinco pisos); esta tabla es su versión actualizada en Markdown.

| Capa | Qué hace | Estado real | Fuente |
|---|---|---|---|
| Entrada desde Twitch | `!join` abre el lobby con código y enlace público | Documentado; `!join` público en `docs/OPERATING.md`; ajustes de prenda en rama | `main` + `agent/devin/prenda-arena-integration` |
| Lobby y catálogo | Elegir juego; catálogo con créditos por rol | Catálogo en `templates/README.md` (marble-race, chat-trivia, chat-vs-streamer, chess-simul, community-grove, claw-crowd) | `main` |
| Juego en vivo (VM3) | Una VM por sesión; reset al cambiar código | Spec y runtime en rama, sin fusionar | `agent/devin/vm3-runtime` (#25) |
| Ciclo de co-creación (VM1/VM2) | Builder y revisión adversarial, sólo por controlador | Diseño documentado; sin fusionar | `docs/ROADMAP.md` |
| Arena Guard y aprobación | Streamer aprueba hash exacto antes de publicar | Documentado en ROADMAP; implementación pendiente | `docs/ROADMAP.md` |
| Creadores y economía | Fondo comunitario y ledger; claves en bóveda | Documentado; sin pagos reales | `docs/ROADMAP.md` |
| Pinturillo | Juego de dibujo con aprobación del streamer | Idea; sin rama propia | `labs/vibe-arena` |

Nota: `games/orc-hold-arena` existe sólo en el checkout local, sin commitear; no está en ninguna rama subida.
