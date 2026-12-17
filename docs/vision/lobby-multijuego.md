# Lobby multijuego: spec de visión (sin código)

Estado: **propuesta para revisión**. Lo marcado «pendiente» no está decidido.

## Idea

Un viewer escribe `!join` en el chat de **Twitch o de Kick** (o usa el enlace público de `!join`) y entra a un **lobby** con código. Desde ahí participa en un juego que el streamer eligió. El juego corre en la nube (CreateOS), nunca en el PC del streamer; el viewer recibe el stream de frames y envía input por el funnel.

- **Prefijo de comandos**: configurable (`chat.commandPrefix`, por defecto `!`). Nunca `/`: el cliente de Twitch y de Kick intercepta los comandos con barra antes de que llegue al bot.
- **Los viewers sólo proponen.** El streamer decide qué juego corre en la VM y qué se vibe-codea. Los comandos de chat no dejan que un viewer elija el juego en vivo ni dispare una construcción.

## Catálogo inicial

- **Teeworlds-rs**: sala de espera o juego corto.
- **Ajedrez simultáneo**: partidas simultáneas con el streamer.
- **Ripe & Ready** (antes `shooty-fruti`): renombrado; juego de disparos de fruta.
- **kakIO**: juego de cartas propio contra rivales con IA, tipo «Shithead»: gana quien primero se queda sin cartas. Resumen según el repo `Grizaceo/care-de-caca` (sólo lectura):
  - **Fases**: primero la mano, luego las cartas boca arriba y al final las boca abajo (se dan vuelta sin verlas).
  - **Turno**: hay que jugar una carta igual o mayor a la de arriba del montón. Si no se puede, el jugador recoge todo el montón.
  - **Cartas especiales**: el 2 va sobre cualquier carta. El 10 quema el montón y el jugador repite turno. Después del 7, la siguiente carta debe ser 7 o menor. La J invierte el sentido. Con el Joker, el siguiente jugador recoge el montón y pierde el turno. Cuatro cartas iguales seguidas también queman el montón.
  - **Opcionales** (`RuleSet`, por defecto): el 8 salta turno (desactivado) y «alta tensión» (desactivada; ~3 s para cortar con una carta del mismo valor). Quemar con 10 y J invierte están activos.
  - **Dónde están**: `engine.py`, `constants.py`, `core/rule_sets.py` y el modal «Cómo jugar» del frontend.
- **Tetris99-rs**: **pendiente de decisión (marca)**. Riesgo de marca (Tetris Holding). No se incluye hasta decidir nombre o licencia.

## Principios

- Tres zonas: bóveda (controlador, claves, journals), funnel (puerta pública, sin valor) y VMs de juego, construcción y revisión.
- Código no confiable sólo corre en VMs. Nada de juego se ejecuta en el controlador ni en el PC del viewer.
- **La VM de juego (VM3) nunca se crea sola.** La crea, pausa y borra el streamer desde Vibe Togueter. Al arrancar el servidor no se abre ninguna VM.
- Cada sesión tiene una VM3 que se resetea al cambiar el juego o el código.
- El streamer aprueba el hash exacto antes de publicar un juego nuevo o reparado.

## Modo nube y modo local

- **Modo nube (por defecto)**: VMs en proveedor, con tope de gasto y duración.
- **Modo local (libvirt/VoxL)**: sólo bajo responsabilidad del dueño. **Pendiente** de decidir si se ofrece a viewers.
- Un juego generado nunca cae de vuelta al PC del streamer. Si la VM falla, la sesión se detiene.

## Modo vibe (opcional)

El streamer decide si se vibe-codea un juego nuevo. Un viewer puede proponer una idea, pero no lo construye por sí mismo.

1. **VM1 construcción**: genera el juego. Sin red salvo la clave del broker.
2. **VM2 revisión**: prueba adversarialmente con un arnés sin red y vuelve a una imagen limpia antes de cada reprueba.
3. **VM3 juego**: corre el juego aprobado. Sustituirlo requiere aprobación del hash por el streamer.

Quien cambia el código no firma el resultado. Builder y revisor no se hablan por red; todo pasa por el controlador como datos.

## Pendiente

- kakIO, dos discrepancias del repo `care-de-caca`:
  - **Farol**: `docs/CUSTOM_RULE_PRESETS.md` documenta `challenge_liar`, pero ese código no existe en el motor ni en el modal (que dice que no hay desafío). Decidir si se implementa o se quita de la documentación.
  - **Límite de mazos**: con `multi_deck_count=4` salen 212 cartas y el motor acepta 200 como máximo.
- Decisión sobre Tetris99-rs (nombre o licencia).
- Política de pagos y fondo comunitario por juego (ver `docs/ROADMAP.md`).
- Si el modo local se ofrece a viewers o queda sólo para el streamer.
- Pausa que pause la VM real en el proveedor (hoy el botón pausa la partida, no la VM), y prueba con CreateOS real.
- Cuántas sesiones simultáneas soporta el funnel.

## Estado de ramas y PR

| Parte | Rama | PR | Estado |
|---|---|---|---|
| VM3 runtime y funnel (incluye Kick → VM3 Tee en CreateOS) | `agent/devin/kick-tee-vm3` | #24 | **Fusionado en `main`** (466113a) |
| Modo C VoxL y funnel | `agent/devin/mode-c-voxl` | #26 | **Fusionado en `main`** (45bf1bd) |
| VM3 runtime (solo) | `agent/devin/vm3-runtime` | #25 | Cerrado; código contenido en #24; rama conservada |
| Extensiones de juego | `agent/devin/va-game-extensions` | #27 | Cerrado; árbol idéntico a #25; rama conservada |
| Juego squeak-kitchen | `agent/devin/squeak-kitchen` | #28 | Borrador; sin conflictos con `main` ni con las demás ramas |
| Puente prenda-arena (pawnshop) | `agent/devin/prenda-arena-integration` | #29 | Borrador; con `main` al día; pendiente de decidir fusión |
| Documentación de esta propuesta | `agent/devin/lobby-multijuego-docs` | #30 | Borrador |

Orden sugerido para lo que falta: #29 (ya al día con `main`), luego #28. #24 y #26 ya están en `main`. Nada se fusiona sin revisión.
