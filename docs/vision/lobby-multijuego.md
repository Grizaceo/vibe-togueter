# Lobby multijuego: spec de visión (sin código)

Estado: **propuesta para revisión**. Los puntos marcados «pendiente» no están decididos.

## Idea

Un viewer escribe `!join` en el chat de Twitch (o usa el enlace público de `!join`) y entra a un **lobby** con código. Desde ahí elige un juego del catálogo. El juego corre en la nube, nunca en el PC del streamer, y el viewer recibe sólo el stream de frames y envía input por el funnel.

Juegos iniciales del catálogo:

- **Teeworlds-rs**: sala de espera o juego corto.
- **Chess simul**: partidas simultáneas con el streamer.
- **Ripe & Ready** (antes `shooty-fruti`): renombrado; juego de disparos de fruta.
- **Care de Caca**: versión pre-hecha del catálogo.
- **Tetris99-rs**: **pendiente**. Riesgo de marca (Tetris Holding). No se incluye hasta decidir nombre o licencia.

## Principios heredados

- Tres zonas: bóveda (controlador, claves, journals), funnel (puerta pública, sin valor) y VMs de juego/construcción/revisión.
- Código no confiable sólo corre en VMs. Nada de juego se ejecuta en el controlador ni en el PC del viewer.
- Cada sesión tiene una VM de juego (VM3) que se resetea al cambiar el juego o el código.
- El streamer aprueba el hash exacto antes de publicar un juego nuevo o reparado.

## Modo nube y modo local

- **Modo nube (por defecto)**: VMs en proveedor, con tope de gasto y duración.
- **Modo local (libvirt/VoxL)**: sólo bajo responsabilidad del dueño. **Pendiente** de decidir si se expone a viewers.
- Un juego generado nunca cae de vuelta al PC del streamer. Si la VM falla, la sesión se detiene.

## Modo vibe (opcional)

Un viewer puede pedir construir un juego nuevo:

1. **VM1 construcción**: genera el juego. No tiene red salvo la clave broker.
2. **VM2 revisión**: prueba adversarialmente con un arnés sin red y se resetea antes de cada reprueba.
3. **VM3 juego**: corre el juego aprobado. Sustituir requiere aprobación del hash.

Quien cambia el código no firma el resultado. Builder y revisor no se hablan por red; todo pasa por el controlador como datos.

## Pendiente

- Política de pagos y fondo comunitario por juego (ver `docs/ROADMAP.md`).
- Si el modo local se ofrece a viewers o queda sólo para el streamer.
- Nombre definitivo de Tetris99-rs.
- Cuántas sesiones simultáneas soporta el funnel.

## Ramas que implementan partes (sin fusionar)

| Parte | Rama | PR (borrador) |
|---|---|---|
| VM3 runtime | `agent/devin/vm3-runtime` | #25 |
| Modo C VoxL y funnel | `agent/devin/mode-c-voxl` | #26 |
| Extensiones de juego | `agent/devin/va-game-extensions` | #27 |
| Juego squeak-kitchen | `agent/devin/squeak-kitchen` | #28 |
| Puente prenda-arena (pawnshop) | `agent/devin/prenda-arena-integration` | #29 |
| Tee collective en CreateOS | `agent/devin/kick-tee-vm3` | #24 |

Orden de fusión propuesto: #25 (base VM3), luego #26 y #27 rebasados, después #28 y #29. Nada se fusiona sin revisión.
