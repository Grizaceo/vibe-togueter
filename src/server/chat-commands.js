import fs from "node:fs";
import path from "node:path";
import { REMOTE_ADAPTERS } from "../protocol/adapters/index.js";
import { ChatGate } from "../traffic.js";
import { roundApprovalActor } from "../approval-delegation.js";
import { teeEntryURL } from "../tee-join.js";
import { chatPrincipal, CHAT_PLATFORMS } from "../identity.js";

export function createChatCommands({
  ROOT,
  IDEAS_FILE,
  TWITCH_CHANNEL,
  getPublicURL,
  replies,
  chatEffects,
  crowdBursts,
  teeSession,
  feed,
  host,
  requestFallback,
  approvalDelegation,
  predictions,
  remoteGames,
  ideaRounds,
  requireNoPendingArtifact,
  claimPairing = null,
  prendaBridge = null,
  prendaArena = null,
  commandPrefix = "!",
}) {
  // Command prefix is configurable, but never "/": Twitch and Kick clients
  // intercept slash commands before the bot sees them.
  const PREFIX = /^[!?.$%#-]{1,2}$/.test(commandPrefix) ? commandPrefix : "!";
  const chatGate = new ChatGate();

  // Game-side customer lines and deal outcomes go back to stream chat.
  // deal-update is intentionally not relayed (too noisy for chat).
  if (prendaBridge) {
    prendaBridge.onLine = (msg) => {
      try {
        if (msg.kind === "arena-line" && msg.user) {
          const who = String(msg.user.name || "viewer").slice(0, 24);
          const line = `🏪 ${who}: ${String(msg.text || "").slice(0, 200)}`;
          feed("chat", line);
          replies[msg.user.source]?.(line);
        } else if (msg.kind === "customer-spawn" && msg.customer?.chatUser) {
          const who = String(msg.customer.chatUser.name || "viewer").slice(0, 24);
          feed("system", `Pawnshop: ${who} is now a customer.`);
        } else if (msg.kind === "deal-open") {
          feed("system", "Pawnshop: a negotiation started at the counter.");
        } else if (msg.kind === "deal-closed") {
          const price = msg.deal?.price;
          feed(
            "system",
            msg.result === "sold"
              ? `Pawnshop: deal closed${Number.isFinite(price) ? ` at $${price}` : ""}.`
              : `Pawnshop: deal ended (${msg.result || "closed"}).`,
          );
        }
      } catch {}
    };
  }

  function handleChat(message) {
    let { user, text, source, messageId, participantId } = message;
    text = String(text).slice(0, text.startsWith("!idea ") ? 10000 : 200);
    user = String(user).slice(0, 100);
    // Roles come from the platform (IRC tags, signed Kick payload), never a name.
    const principal = chatPrincipal(message, { twitchChannel: TWITCH_CHANNEL });
    const isModerator = principal.moderator;
    const platformName = principal.platform === "kick" ? "Kick" : "Twitch";
    if (
      CHAT_PLATFORMS.includes(source) &&
      text.trim() === "!fallback" &&
      (isModerator || principal.broadcaster)
    ) {
      requestFallback(`Requested by ${platformName} moderator ${user}`);
      return;
    }
    const control = chatEffects.command(
      { source, user, isModerator, isBroadcaster: principal.broadcaster },
      text,
    );
    if (control.handled) {
      if (control.changed) {
        if (chatEffects.blocked) {
          crowdBursts.reset();
          teeSession.pause("chat-effects");
        } else teeSession.resume("chat-effects");
        feed(
          "system",
          chatEffects.blocked
            ? "Chat effects paused by " + user
            : "Chat effects resumed by " + user,
        );
      }
      return;
    }
    if (!chatGate.accept(source, principal.platformId || participantId || user))
      return;
    feed("chat", `${user}: ${text}`);
    if (
      !chatEffects.blocked &&
      !host.error &&
      host.gameDir === path.join(ROOT, "games", "community-grove")
    ) {
      const bonus = crowdBursts.accept(
        { source, user, id: principal.id || undefined },
        text,
      );
      if (bonus) {
        host.effect("crowd-bonus", [bonus], null);
        feed(
          "system",
          `${bonus.participants} distinct viewers unlocked a ${bonus.kind} bonus!`,
        );
      }
    }
    // Pawnshop (prenda-arena): while the chat bridge is live, viewer chat
    // drives customer slots. Game commands are consumed here; free text is
    // forwarded as customer speech and still feeds the normal chat log.
    if (prendaBridge?.status().enabled && prendaBridge.accepts(text)) {
      prendaBridge
        .command(text, {
          source,
          user,
          id: principal.platformId || participantId || undefined,
        })
        .catch(() => {});
      if (prendaBridge.commandName(text)) return; // consumed pawnshop command
    }
    // Declared bursts: any manifest may unlock its own crowd moment the same
    // way. Lines starting with "!" are commands, never burst tokens.
    if (
      crowdBursts?.enabled &&
      !chatEffects.blocked &&
      !host.error &&
      !text.startsWith(PREFIX)
    ) {
      const hit = host.crowd?.({ platform: source, identity: principal.id }, text);
      if (hit) {
        const b = host.game?.manifest?.chat?.bursts?.find(
          (x) => x.name === hit,
        );
        feed("system", `${b?.distinct ?? "?"} distinct viewers unlocked ${hit}!`);
      }
    }
    if (!text.startsWith(PREFIX)) return;
    const [cmd, ...args] = text.slice(PREFIX.length).split(/\s+/);
    // meta commands handled by infra
    if (
      cmd === "join" ||
      cmd === "unirse" ||
      cmd === "entrar" ||
      cmd === "jugar-link"
    ) {
      // The reply is public: anyone may click it, so it never carries the
      // requester's name. The entry page asks each viewer for their own name.
      const say = (text) =>
        replies[source] ? replies[source](text) : feed("system", text);
      // "!join <code>": the tab that showed this code takes this chat account's
      // seat. Only the feed hears about it, so pairing never floods the chat.
      if (args[0] && claimPairing) {
        const result = claimPairing(args[0], principal);
        feed(
          "system",
          result.ok
            ? `${result.name} (${principal.platform}) paired a seat.`
            : `${PREFIX}join code from ${user}: ${result.reason}.`,
        );
        return;
      }
      const publicURL = getPublicURL();
      if (!publicURL) {
        say(
          `No live game link right now (the public tunnel is down). The streamer has been notified; try ${PREFIX}join again in a minute.`,
        );
        if (replies[source])
          feed("system", `${PREFIX}join from ${user}: no live public link to share.`);
        return;
      }
      const teeGame = remoteGames.entries.find(
        (g) => g.adapter === "tee" && g.joinByDefault === true,
      );
      if (teeGame) {
        say(`Join with your own tee: ${teeEntryURL(publicURL, teeGame.id)}`);
        return;
      }
      // Optional: pawnshop mode hands !join to the pawnshop entry page.
      if (prendaArena?.takeoverJoin === true) {
        say(`Play the pawnshop: ${publicURL}/pawn-play.html`);
        return;
      }
      say(`Join the game: ${publicURL}/`);
      return;
    }
    const actor = {
      id: principal.platformId || participantId || user,
      name: user,
      source,
      owner: principal.broadcaster,
    };
    if (cmd === "delegate") {
      try {
        if (args[0] === "off") approvalDelegation.revoke(actor);
        else approvalDelegation.set(actor, args[0], Number(args[1]) * 60);
        const grant = approvalDelegation.public();
        feed(
          "system",
          grant
            ? "Round input approval delegated to @" +
                grant.name +
                " for " +
                args[1] +
                " minutes."
            : "Round approval delegation revoked.",
        );
      } catch (error) {
        feed("system", user + ": " + error.message);
      }
      return;
    }
    if (cmd === "predict" || cmd === "prediction") {
      try {
        if (cmd === "predict") {
          predictions.vote(actor, args.join(" "));
          feed("system", user + ": prediction saved.");
        } else {
          const action = args.shift();
          if (action === "open")
            predictions.open(actor, args.join(" ").split("|"));
          else if (action === "lock") predictions.lock(actor);
          else if (action === "resolve")
            predictions.resolve(actor, args.join(" "));
          else if (action === "cancel") predictions.cancel(actor);
          else
            throw Error(
              "Use !prediction open choice|choice, lock, resolve choice, or cancel.",
            );
          feed("system", "Chat prediction: " + predictions.public()?.phase);
        }
      } catch (error) {
        feed("system", user + ": " + error.message);
      }
      return;
    }
    if (cmd === "fallback") {
      if (CHAT_PLATFORMS.includes(source) && (actor.owner || isModerator))
        requestFallback(`Requested by ${platformName} moderator ${user}`);
      return;
    }
    if (cmd === "tee") {
      const action = args[0] || "status";
      if (action === "on" || action === "off") {
        if (!actor.owner) return;
        if (teeSession.managedByConsole) {
          feed("system", "La VM3 la crea, pausa o borra el streamer desde Vibe Togueter.");
          return;
        }
        if (action === "off") {
          teeSession.stop("disabled");
          feed("system", "Tee chat bridge disabled.");
          return;
        }
        const game = remoteGames.entries.find(
          (g) => REMOTE_ADAPTERS[g.adapter]?.chatControl,
        );
        if (!game) {
          feed("system", "No Tee runtime configured.");
          return;
        }
        teeSession
          .start(game, TWITCH_CHANNEL)
          .then(() => {
            feed(
              "system",
              "Tee crowd ready: !tee left|right|jump|hook|fire|stop",
            );
            replies.twitch?.(
              "Tee crowd ready: !tee left|right|jump|hook|fire|stop",
            );
          })
          .catch((error) => feed("system", "Tee bridge: " + error.message));
      } else if (CHAT_PLATFORMS.includes(source) && !chatEffects.blocked) {
        const routed = teeSession.chat({
          cmd: action,
          args: [],
          actor: {
            key: principal.id || participantId || user,
            name: user,
            platform: source,
            moderator: !!isModerator,
            broadcaster: !!principal.broadcaster,
          },
        });
        if (routed === "effect") feed("system", `${user}: Tee ${action}`);
      }
      return;
    }
    if (cmd === "pawn") {
      const action = args[0] || "status";
      if (action === "on" || action === "off") {
        if (!actor.owner) {
          feed("system", `${user}: only the streamer controls the pawnshop bridge.`);
          return;
        }
        if (action === "off") {
          prendaBridge?.stop("owner disabled");
          feed("system", "Pawnshop chat bridge disabled.");
          return;
        }
        const bridgeURL = prendaArena?.bridgeURL;
        if (!bridgeURL || !prendaBridge) {
          feed("system", "No pawnshop bridge configured (prendaArena.bridgeURL).");
          return;
        }
        prendaBridge
          .start(bridgeURL)
          .then(() => {
            feed(
              "system",
              "Pawnshop open! Viewers: !pawn join to play in browser, !sell to sell from chat, then !offer/!accept/!decline.",
            );
            replies[source]?.(
              "Pawnshop open! !pawn join to play · !sell to become a customer · !offer/!accept/!decline to negotiate",
            );
          })
          .catch((error) => feed("system", "Pawnshop bridge: " + error.message));
        return;
      }
      if (action === "join" || action === "play") {
        const publicURL = getPublicURL();
        if (!publicURL) {
          feed("system", "No live game link right now.");
          return;
        }
        const link = `${publicURL}/pawn-play.html`;
        feed("system", `Play the pawnshop: ${link}`);
        replies[source]?.(`Play the pawnshop: ${link}`);
        return;
      }
      const st = prendaBridge?.status() || { enabled: false };
      feed(
        "system",
        `Pawnshop: ${st.enabled ? st.reason || "on" : "off"} · commands ${st.commands || 0} · lines ${st.lines || 0}`,
      );
      return;
    }
    if (["idea", "vote", "build"].includes(cmd)) {
      try {
        if (cmd === "idea") {
          const result = ideaRounds.propose(actor, args.join(" "), messageId);
          if (!result.duplicate) {
            const idea = result.round.ideas.find((i) => i.id === result.ideaId);
            fs.appendFileSync(
              IDEAS_FILE,
              JSON.stringify({
                user,
                idea: idea.text,
                source,
                at: Date.now(),
                roundId: result.round.id,
                ideaId: idea.id,
              }) + "\n",
            );
            feed(
              "system",
              `Idea saved: #${idea.id} by ${user}. ${result.round.ideas.length}/${result.round.settings.maxIdeas}.`,
            );
          }
        } else if (cmd === "vote") {
          ideaRounds.vote(actor, Number(args[0]), messageId);
          feed("system", `${user}: ballot updated.`);
        } else {
          const action = args[0] || "status";
          if (action === "open") {
            requireNoPendingArtifact();
            ideaRounds.open(actor);
          } else if (action === "vote") ideaRounds.startVoting(actor);
          else if (action === "close") ideaRounds.finishVoting(actor);
          else if (action === "choose")
            ideaRounds.select(actor, args.slice(1).map(Number));
          else if (action === "approve")
            ideaRounds.approve(
              roundApprovalActor(actor, isModerator, approvalDelegation),
              { roundId: ideaRounds.current()?.id, reviewToken: args[1] },
            );
          else if (action === "cancel") ideaRounds.cancel(actor);
          else if (action !== "status")
            throw new Error(
              "Use !build open|vote|close|choose IDs|approve|cancel|status.",
            );
          const round = ideaRounds.public();
          const state = round
            ? `${round.phase}: ${round.ideas.length} ideas, ${round.voters} voters`
            : "no round";
          const review = round?.reviewToken
            ? " · approval token " + round.reviewToken
            : "";
          feed("system", "Build round " + state + review);
          if (replies[source]) replies[source]("Build round " + state + review);
        }
      } catch (error) {
        feed("system", `${user}: ${error.message}`);
        if (replies[source]) replies[source](error.message);
      }
      return;
    }
    if (chatEffects.blocked) return;
    const handled = host.chat({
      cmd,
      args,
      actor: {
        key: principal.id || participantId || user,
        name: user,
        platform: source,
        moderator: !!isModerator,
        broadcaster: !!principal.broadcaster,
      },
    });
    if (handled === "effect") feed("system", `${user} used !${cmd}`);
  }

  return handleChat;
}
