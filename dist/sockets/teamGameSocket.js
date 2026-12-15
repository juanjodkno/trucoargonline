"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.getAdminLiveTeamMatches = getAdminLiveTeamMatches;
exports.setupTeamSocketEvents = setupTeamSocketEvents;
const crypto_1 = __importDefault(require("crypto"));
const privateTables_1 = require("./privateTables");
const teamTrucoGame_1 = require("../game/teamTrucoGame");
const trucoEngine_1 = require("../game/trucoEngine");
const userService_1 = require("../auth/userService");
const activeGameRegistry_1 = require("./activeGameRegistry");
const TEAM_TANTOS_MS = 3000;
const TEAM_LAST_CARD_MS = 1000;
const TEAM_CHOICE_MS = 80_000;
const TEAM_CREATOR_WAIT_MS = 5 * 60_000;
const teamRooms = new Map();
const pendingTeamCreations = new Set();
const pendingTeamJoins = new Set();
// Solo copia datos públicos de partidas completas, usando los equipos elegidos.
function getAdminLiveTeamMatches() {
    return Array.from(teamRooms.values())
        .filter(room => room.phase === 'PLAYING' && room.players.length === 4 &&
        !room.settlementInProgress && !room.settlementComplete &&
        room.scoreA < room.targetPoints && room.scoreB < room.targetPoints)
        .map(room => {
        const players = [...room.players].sort((a, b) => a.seat - b.seat);
        const disconnectedPlayers = players.filter(p => !p.connected || !!room.disconnectDeadlines[p.seat]).map(p => p.userId);
        return {
            id: room.roomId,
            mode: '2vs2',
            teams: [players.filter(p => p.team === 'A').map(p => p.userId), players.filter(p => p.team === 'B').map(p => p.userId)],
            score: [room.scoreA, room.scoreB],
            betPerPlayer: room.betAmount,
            targetPoints: room.targetPoints,
            withFlor: room.withFlor,
            state: disconnectedPlayers.length ? 'reconnecting' : room.transitioning ? 'between_hands' : 'playing',
            disconnectedPlayers
        };
    });
}
const otherTeam = (team) => team === 'A' ? 'B' : 'A';
const scoreFor = (room, team) => team === 'A' ? room.scoreA : room.scoreB;
function addScore(room, team, points) {
    if (team === 'A')
        room.scoreA += points;
    else
        room.scoreB += points;
}
function formatCall(call) {
    return call
        .replace('VALE_4', 'VALE 4')
        .replace('REAL_ENVIDO', 'REAL ENVIDO')
        .replace('FALTA_ENVIDO', 'FALTA ENVIDO')
        .replace('CONTRAFLOR_AL_JUEGO', 'CONTRAFLOR AL JUEGO')
        .replaceAll('_', ' ');
}
function roomLog(room, text) {
    room.logs.push(text);
    if (room.logs.length > 200)
        room.logs.splice(0, room.logs.length - 200);
}
function pushTeamChat(room, team, fromSeat, fromUserId, text) {
    const list = room.teamChats[team] || (room.teamChats[team] = []);
    list.push({
        id: crypto_1.default.randomBytes(6).toString('hex'),
        fromSeat,
        fromUserId,
        team,
        text,
        at: Date.now()
    });
    if (list.length > 40)
        list.splice(0, list.length - 40);
}
function seatOrderFrom(manoSeat) {
    return [0, 1, 2, 3].map(i => (manoSeat + i) % 4);
}
function getSeat(room, seat) {
    return room.players.find(p => p.seat === seat);
}
function getSeatBySocket(room, socketId) {
    return room.players.find(p => p.socketId === socketId);
}
function getSeatByUser(room, userId) {
    const key = String(userId || '').trim().toLowerCase();
    return room.players.find(p => p.userId.toLowerCase() === key);
}
function releaseTeamRoomPresence(room) {
    for (const player of room.players) {
        (0, activeGameRegistry_1.releaseActiveGame)(player.userId, '2v2', room.roomId);
    }
}
function makeRoomId() {
    return `2v2_${crypto_1.default.randomBytes(4).toString('hex')}`;
}
function makeEntryToken() {
    return crypto_1.default.randomBytes(6).toString('hex');
}
function getRoundCards(room, seat) {
    return room.round?.getAllCardsForSeat(seat) || [];
}
function seatHasFlor(room, seat) {
    return !!room.round && (0, trucoEngine_1.hasFlor)(getRoundCards(room, seat));
}
function teamHasFlor(room, team) {
    return room.players.some(p => p.team === team && seatHasFlor(room, p.seat));
}
function envidoPoints(room) {
    const chain = room.envidoChain;
    if (!chain.length)
        return { accepted: 0, declined: 1 };
    const value = (call) => call === 'ENVIDO' ? 2 : call === 'REAL_ENVIDO' ? 3 : 0;
    const last = chain[chain.length - 1];
    let accepted = 0;
    if (last === 'FALTA_ENVIDO') {
        accepted = Math.max(1, room.targetPoints - Math.max(room.scoreA, room.scoreB));
    }
    else {
        accepted = chain.reduce((sum, call) => sum + value(call), 0);
    }
    let declined = 1;
    if (chain.length > 1) {
        declined = chain.slice(0, -1).reduce((sum, call) => sum + value(call), 0) || 1;
    }
    return { accepted, declined };
}
function florPoints(room, accepted) {
    const chain = room.florChain;
    const last = chain[chain.length - 1] || 'FLOR';
    // Misma lógica oficial que 1vs1:
    // FLOR -> Con Flor me Achico = 4
    // FLOR -> CONTRAFLOR -> No Quiero = 4
    // FLOR -> CONTRAFLOR AL JUEGO -> No Quiero = 4
    // FLOR -> CONTRAFLOR -> CONTRAFLOR AL JUEGO -> No Quiero = 6
    // CONTRAFLOR querida = 6
    // CONTRAFLOR AL JUEGO querida = puntos restantes para terminar.
    if (!accepted) {
        if (last === 'CONTRAFLOR')
            return 4;
        if (last === 'CONTRAFLOR_AL_JUEGO') {
            return chain.includes('CONTRAFLOR') ? 6 : 4;
        }
        if (last === 'FLOR')
            return 4;
        return 3;
    }
    if (last === 'CONTRAFLOR_AL_JUEGO') {
        return room.targetPoints - Math.max(room.scoreA, room.scoreB);
    }
    if (last === 'CONTRAFLOR')
        return 6;
    // FLOR -> QUIERO directo no existe.
    // Queda como resguardo interno, igual que en 1vs1.
    return 6;
}
function bestEnvidoForTeam(room, team) {
    const order = seatOrderFrom(room.manoSeat);
    const candidates = room.players
        .filter(p => p.team === team)
        .map(p => ({ seat: p.seat, userId: p.userId, score: (0, trucoEngine_1.calculateEnvido)(getRoundCards(room, p.seat)) }));
    candidates.sort((a, b) => b.score - a.score || order.indexOf(a.seat) - order.indexOf(b.seat));
    return candidates[0];
}
function bestFlorForTeam(room, team) {
    const order = seatOrderFrom(room.manoSeat);
    const candidates = room.players
        .filter(p => p.team === team && seatHasFlor(room, p.seat))
        .map(p => ({ seat: p.seat, userId: p.userId, score: (0, trucoEngine_1.calculateFlor)(getRoundCards(room, p.seat)) }));
    candidates.sort((a, b) => b.score - a.score || order.indexOf(a.seat) - order.indexOf(b.seat));
    return candidates[0] || null;
}
function chooseByMano(room, a, b) {
    if (a.score > b.score)
        return (0, teamTrucoGame_1.teamForSeat)(a.seat);
    if (b.score > a.score)
        return (0, teamTrucoGame_1.teamForSeat)(b.seat);
    const order = seatOrderFrom(room.manoSeat);
    return order.indexOf(a.seat) < order.indexOf(b.seat) ? (0, teamTrucoGame_1.teamForSeat)(a.seat) : (0, teamTrucoGame_1.teamForSeat)(b.seat);
}
function canRaiseEnvido(room, callType) {
    const chain = room.envidoChain;
    if (chain.includes('FALTA_ENVIDO'))
        return false;
    if (callType === 'FALTA_ENVIDO')
        return true;
    if (callType === 'REAL_ENVIDO')
        return !chain.includes('REAL_ENVIDO');
    if (callType === 'ENVIDO') {
        return !chain.includes('REAL_ENVIDO') && chain.filter(c => c === 'ENVIDO').length < 2;
    }
    return false;
}
function canInitiateTantos(room, seat) {
    if (!room.round || room.round.currentTrickIndex !== 0)
        return false;
    if (room.round.envidoResolved || room.round.florResolved)
        return false;
    return !room.round.hasSeatPlayedAnyCard(seat.seat);
}
function canSingFlor(room, seat) {
    if (!room.withFlor || !seatHasFlor(room, seat.seat))
        return false;
    if (canInitiateTantos(room, seat))
        return true;
    const singers = room.soloFlorSingers || [];
    return !!room.round && room.round.currentTrickIndex === 0 &&
        !room.round.hasSeatPlayedAnyCard(seat.seat) && !singers.includes(seat.seat) &&
        singers.some(index => getSeat(room, index)?.team === seat.team);
}
// Si un equipo se va al mazo durante la primera baza, el punto extra de Envido
// corresponde cuando el equipo rival todavía tenía al menos un jugador que
// conservaba su oportunidad real de cantar Envido (aún no había jugado carta).
// Ej.: J1 juega, J2 juega, J3 se va al mazo -> J4 todavía podía cantar Envido,
// por lo que el equipo rival recibe Truco (1) + Envido no cantado (1) = 2.
function opponentStillHadEnvidoOpportunity(room, foldingTeam) {
    if (!room.round || room.round.currentTrickIndex !== 0)
        return false;
    if (room.round.envidoResolved || room.round.florResolved)
        return false;
    const winningTeam = otherTeam(foldingTeam);
    return room.players.some(player => {
        if (player.team !== winningTeam)
            return false;
        if (room.round.hasSeatPlayedAnyCard(player.seat))
            return false;
        // Con Flor habilitada, un jugador con Flor no tiene Envido disponible.
        if (room.withFlor && seatHasFlor(room, player.seat))
            return false;
        return true;
    });
}
function disconnectedPlayers(room) {
    return room.players.filter(player => !player.connected);
}
function getTeamTimerContext(room) {
    if (room.phase !== 'PLAYING' || !room.round || room.transitioning || room.round.isFinished)
        return null;
    if (room.envidoDeclarationActive) {
        const seat = room.envidoSonBuenasSeat ?? room.envidoDeclarationOrder[room.envidoDeclarationIndex] ?? null;
        if (seat == null)
            return null;
        const player = getSeat(room, seat);
        return {
            key: `ENVIDO_DECL:${seat}:${room.envidoDeclarationIndex}:${room.envidoSonBuenasSeat ?? 'N'}`,
            seat,
            team: player?.team ?? (0, teamTrucoGame_1.teamForSeat)(seat),
            label: `${room.florDeclarationActive ? 'Flor' : 'Envido'}: ${player?.userId || `J${seat + 1}`}`
        };
    }
    if (room.pendingCall) {
        return {
            key: `CALL:${room.pendingCall.kind}:${room.pendingCall.callType}:${room.pendingCall.callerSeat}:${room.pendingCall.responderTeam}`,
            seat: null,
            team: room.pendingCall.responderTeam,
            label: `Responde Equipo ${room.pendingCall.responderTeam}`
        };
    }
    const seat = room.round.currentTurnSeat;
    const player = getSeat(room, seat);
    return {
        key: `TURN:${seat}:${room.round.currentTrickIndex}:${room.round.players.reduce((n, p) => n + p.cardsPlayed.filter(Boolean).length, 0)}`,
        seat,
        team: player?.team ?? (0, teamTrucoGame_1.teamForSeat)(seat),
        label: player ? `Turno: ${player.userId}` : `Turno: J${seat + 1}`
    };
}
function stopTeamTurnInterval(room) {
    if (room.turnInterval) {
        clearInterval(room.turnInterval);
        room.turnInterval = undefined;
    }
}
function clearTeamTurnTimer(room) {
    stopTeamTurnInterval(room);
    room.turnDeadline = undefined;
    room.turnTimerContext = null;
    room.pausedTurnMs = undefined;
}
function pauseTeamTurnTimer(room) {
    const context = getTeamTimerContext(room);
    if (room.turnDeadline) {
        room.pausedTurnMs = Math.max(1000, room.turnDeadline - Date.now());
    }
    else if (room.pausedTurnMs == null) {
        room.pausedTurnMs = 30000;
    }
    if (context)
        room.turnTimerContext = context.key;
    stopTeamTurnInterval(room);
    room.turnDeadline = undefined;
}
function teamDisconnectSnapshot(room) {
    const now = Date.now();
    return room.players
        .filter(player => !player.connected && room.disconnectDeadlines[player.seat])
        .map(player => ({
        seat: player.seat,
        userId: player.userId,
        team: player.team,
        deadline: room.disconnectDeadlines[player.seat],
        secondsLeft: Math.max(0, Math.ceil((room.disconnectDeadlines[player.seat] - now) / 1000))
    }))
        .sort((a, b) => a.deadline - b.deadline);
}
function emitTeamTimer(io, room) {
    const context = getTeamTimerContext(room);
    if (!context || !room.turnDeadline)
        return;
    io.to(room.roomId).emit('team_timer_tick', {
        roomId: room.roomId,
        contextKey: context.key,
        seat: context.seat,
        team: context.team,
        label: context.label,
        deadline: room.turnDeadline,
        secondsLeft: Math.max(0, Math.ceil((room.turnDeadline - Date.now()) / 1000))
    });
}
function startTeamTurnTimer(io, room, milliseconds = 30000) {
    const context = getTeamTimerContext(room);
    if (!context || disconnectedPlayers(room).length)
        return;
    stopTeamTurnInterval(room);
    const duration = Math.max(1000, Math.min(30000, Math.round(milliseconds)));
    room.turnTimerContext = context.key;
    room.turnDeadline = Date.now() + duration;
    room.pausedTurnMs = undefined;
    emitTeamTimer(io, room);
    room.turnInterval = setInterval(() => {
        if (room.phase !== 'PLAYING' || disconnectedPlayers(room).length) {
            pauseTeamTurnTimer(room);
            return;
        }
        const liveContext = getTeamTimerContext(room);
        if (!liveContext || liveContext.key !== room.turnTimerContext) {
            stopTeamTurnInterval(room);
            room.turnDeadline = undefined;
            return;
        }
        const remaining = room.turnDeadline ? room.turnDeadline - Date.now() : 0;
        if (remaining > 0) {
            emitTeamTimer(io, room);
            return;
        }
        const expiredContext = room.turnTimerContext;
        stopTeamTurnInterval(room);
        room.turnDeadline = undefined;
        io.to(room.roomId).emit('team_timer_tick', {
            roomId: room.roomId,
            contextKey: expiredContext,
            seat: liveContext.seat,
            team: liveContext.team,
            label: liveContext.label,
            deadline: Date.now(),
            secondsLeft: 0
        });
        handleTeamTimeout(io, room, expiredContext || '');
    }, 1000);
}
function syncTeamTurnTimer(io, room) {
    const context = getTeamTimerContext(room);
    if (!context) {
        clearTeamTurnTimer(room);
        return;
    }
    if (disconnectedPlayers(room).length)
        return;
    if (room.turnTimerContext === context.key && room.turnDeadline && room.turnDeadline > Date.now() && room.turnInterval) {
        return;
    }
    startTeamTurnTimer(io, room, 30000);
}
function resumeTeamTurnTimer(io, room) {
    if (disconnectedPlayers(room).length)
        return;
    const context = getTeamTimerContext(room);
    if (!context) {
        clearTeamTurnTimer(room);
        return;
    }
    const sameContext = room.turnTimerContext === context.key;
    const remaining = sameContext && room.pausedTurnMs != null ? room.pausedTurnMs : 30000;
    startTeamTurnTimer(io, room, remaining);
}
function clearTeamDisconnectTimer(room) {
    if (room.disconnectInterval) {
        clearInterval(room.disconnectInterval);
        room.disconnectInterval = undefined;
    }
    room.disconnectDeadlines = {};
}
function finishTeamMatchByForfeit(io, room, loser, reason) {
    if (room.phase !== 'PLAYING')
        return;
    const winnerTeam = otherTeam(loser.team);
    room.tantoResult = undefined;
    clearTeamTurnTimer(room);
    clearTeamDisconnectTimer(room);
    if (room.transitionTimer) {
        clearTimeout(room.transitionTimer);
        room.transitionTimer = undefined;
    }
    room.phase = 'MATCH_OVER';
    room.transitioning = false;
    room.matchWinnerTeam = winnerTeam;
    room.pendingCall = null;
    room.suspendedTruco = null;
    if (room.round) {
        room.round.isFinished = true;
        room.round.winnerTeam = winnerTeam;
    }
    if (reason === 'ABANDON') {
        roomLog(room, `🏳️ ${loser.userId} abandonó la partida. Equipo ${winnerTeam} gana el partido.`);
    }
    else {
        roomLog(room, `📡 ${loser.userId} no volvió dentro de 180 segundos. Equipo ${winnerTeam} gana por desconexión.`);
    }
    sendRoomState(io, room);
    void settleTeamFinancials(io, room, winnerTeam, reason);
}
function ensureTeamDisconnectInterval(io, room) {
    if (room.disconnectInterval)
        return;
    room.disconnectInterval = setInterval(() => {
        const snapshot = teamDisconnectSnapshot(room);
        if (!snapshot.length) {
            clearTeamDisconnectTimer(room);
            return;
        }
        io.to(room.roomId).emit('team_disconnect_tick', { roomId: room.roomId, players: snapshot });
        const expired = snapshot.find(item => item.secondsLeft <= 0);
        if (!expired)
            return;
        const loser = getSeat(room, expired.seat);
        if (loser)
            finishTeamMatchByForfeit(io, room, loser, 'DISCONNECT_TIMEOUT');
    }, 1000);
}
function startTeamDisconnectGrace(io, room, seat) {
    if (room.phase !== 'PLAYING')
        return;
    const firstDisconnect = disconnectedPlayers(room).length === 1;
    if (firstDisconnect)
        pauseTeamTurnTimer(room);
    if (!room.disconnectDeadlines[seat.seat]) {
        room.disconnectDeadlines[seat.seat] = Date.now() + 180000;
        roomLog(room, `📡 ${seat.userId} perdió la conexión. Esperando 180 segundos para que vuelva.`);
    }
    ensureTeamDisconnectInterval(io, room);
    io.to(room.roomId).emit('team_disconnect_tick', { roomId: room.roomId, players: teamDisconnectSnapshot(room) });
}
function restoreTeamSeatConnection(io, socket, room, seat) {
    if (room.phase === 'CHOOSING_TEAMMATE' && seat.userId === room.creatorId && seat.socketId !== socket.id)
        pauseChoice(io, room);
    const wasDisconnected = !seat.connected || !!room.disconnectDeadlines[seat.seat];
    seat.socketId = socket.id;
    seat.connected = true;
    socket.join(room.roomId);
    if (room.disconnectDeadlines[seat.seat])
        delete room.disconnectDeadlines[seat.seat];
    if (wasDisconnected)
        roomLog(room, `🔌 ${seat.userId} se reconectó.`);
    const remainingDisconnected = disconnectedPlayers(room);
    if (!remainingDisconnected.length) {
        if (room.disconnectInterval) {
            clearInterval(room.disconnectInterval);
            room.disconnectInterval = undefined;
        }
        room.disconnectDeadlines = {};
        if (room.phase === 'PLAYING')
            resumeTeamTurnTimer(io, room);
    }
    else {
        io.to(room.roomId).emit('team_disconnect_tick', { roomId: room.roomId, players: teamDisconnectSnapshot(room) });
    }
}
function handleTeamTimeout(io, room, expiredContext) {
    if (room.phase !== 'PLAYING' || !room.round || disconnectedPlayers(room).length)
        return;
    const context = getTeamTimerContext(room);
    if (!context || context.key !== expiredContext) {
        syncTeamTurnTimer(io, room);
        return;
    }
    if (room.envidoDeclarationActive) {
        const currentSeat = room.envidoSonBuenasSeat ?? room.envidoDeclarationOrder[room.envidoDeclarationIndex];
        const seat = getSeat(room, currentSeat);
        if (!seat)
            return;
        if (room.florDeclarationActive)
            return declareContestedFlor(io, room, seat, true);
        const score = (0, trucoEngine_1.calculateEnvido)(getRoundCards(room, seat.seat));
        const best = room.envidoWinningScore;
        const canBeat = best == null || score > best;
        if (!canBeat) {
            room.envidoDeclarations.push({ seat: seat.seat, userId: seat.userId, score: null, sonBuenas: true });
            roomLog(room, `⏱️ Tiempo agotado: ${seat.userId} dice SON BUENAS automáticamente.`);
            return finishEnvidoDeclarations(io, room);
        }
        room.envidoWinningScore = score;
        room.envidoWinningSeat = seat.seat;
        room.envidoDeclarations.push({ seat: seat.seat, userId: seat.userId, score, sonBuenas: false });
        roomLog(room, `⏱️ Tiempo agotado: ${seat.userId} canta ${score} de Envido automáticamente.`);
        if (score === 0)
            emitRoomAudio(io, room, 'cero.mp3');
        if (room.envidoDeclarationIndex === 0) {
            room.envidoDeclarationIndex = 1;
            return sendRoomState(io, room);
        }
        return finishEnvidoDeclarations(io, room);
    }
    if (room.pendingCall) {
        const pending = room.pendingCall;
        roomLog(room, `⏱️ Tiempo agotado para Equipo ${pending.responderTeam}: se toma como NO QUIERO.`);
        if (pending.kind === 'TRUCO') {
            room.pendingCall = null;
            return finishMatchOrScheduleNext(io, room, pending.callerTeam, pending.previousStake, `${formatCall(pending.callType)} no querido por tiempo`);
        }
        if (pending.kind === 'ENVIDO')
            return resolveEnvido(io, room, false);
        return resolveFlor(io, room, false);
    }
    const seat = getSeat(room, room.round.currentTurnSeat);
    if (!seat)
        return;
    const hand = room.round.getPlayerBySeat(seat.seat)?.cards || [];
    const autoCard = hand[0];
    if (!autoCard)
        return;
    const result = room.round.playCard(seat.seat, autoCard.id);
    if (!result.success)
        return;
    roomLog(room, `⏱️ Tiempo agotado: ${seat.userId} jugó ${String(autoCard.id).replace('_', ' ')} automáticamente.`);
    if (result.isTrickOver) {
        const label = result.trickWinnerTeam === 'PARDA' ? 'Parda' : `Equipo ${result.trickWinnerTeam}`;
        roomLog(room, `✋ Baza: ${label}.`);
    }
    if (result.roundOver && result.winnerTeam) {
        return finishMatchOrScheduleNext(io, room, result.winnerTeam, room.trucoStake, 'bazas');
    }
    const nextSeat = room.round.currentTurnSeat;
    const nextPlayer = getSeat(room, nextSeat);
    if (nextPlayer) {
        roomLog(room, result.isTrickOver ? `➡️ Nueva baza. Sale ${nextPlayer.userId}.` : `➡️ Turno de ${nextPlayer.userId}.`);
    }
    sendRoomState(io, room);
}
function availableActions(room, seat) {
    if (disconnectedPlayers(room).length)
        return [];
    if (room.phase !== 'PLAYING' || !room.round || room.transitioning || room.round.isFinished)
        return [];
    const actions = [];
    if (room.envidoDeclarationActive) {
        if (room.envidoSonBuenasSeat != null) {
            if (seat.seat === room.envidoSonBuenasSeat)
                actions.push('SON_BUENAS_ENVIDO');
            return actions;
        }
        const currentSeat = room.envidoDeclarationOrder[room.envidoDeclarationIndex];
        if (seat.seat !== currentSeat)
            return actions;
        if (room.florDeclarationActive)
            return ['CANTAR_FLOR'];
        const myScore = (0, trucoEngine_1.calculateEnvido)(getRoundCards(room, seat.seat));
        const best = room.envidoWinningScore;
        if (best == null || myScore > best)
            actions.push('CANTAR_ENVIDO');
        else
            actions.push('SON_BUENAS_ENVIDO');
        return actions;
    }
    const pending = room.pendingCall;
    if (pending) {
        if (seat.team !== pending.responderTeam)
            return actions;
        if (pending.kind === 'TRUCO') {
            actions.push('QUIERO_TRUCO', 'NO_QUIERO_TRUCO');
            if (pending.proposedStake === 2)
                actions.push('RETRUCO');
            if (pending.proposedStake === 3)
                actions.push('VALE_4');
            if (pending.proposedStake === 2 && canInitiateTantos(room, seat)) {
                actions.push('ENVIDO', 'REAL_ENVIDO', 'FALTA_ENVIDO');
            }
            if (pending.proposedStake === 2 && canSingFlor(room, seat))
                actions.push('FLOR');
            return actions;
        }
        if (pending.kind === 'ENVIDO') {
            actions.push('QUIERO_ENVIDO', 'NO_QUIERO_ENVIDO');
            for (const call of ['ENVIDO', 'REAL_ENVIDO', 'FALTA_ENVIDO']) {
                if (canRaiseEnvido(room, call))
                    actions.push(call);
            }
            if (room.withFlor && canInitiateTantos(room, seat) && seatHasFlor(room, seat.seat))
                actions.push('FLOR');
            return [...new Set(actions)];
        }
        const last = room.florChain[room.florChain.length - 1];
        if (last === 'FLOR') {
            // Igual que 1vs1: no existe Quiero directo a Flor.
            actions.push('CON_FLOR_ME_ACHICO', 'CONTRAFLOR', 'CONTRAFLOR_AL_JUEGO');
        }
        else if (last === 'CONTRAFLOR') {
            actions.push('QUIERO_FLOR', 'NO_QUIERO_FLOR', 'CONTRAFLOR_AL_JUEGO');
        }
        else if (last === 'CONTRAFLOR_AL_JUEGO') {
            actions.push('QUIERO_FLOR', 'NO_QUIERO_FLOR');
        }
        return actions;
    }
    if (seat.seat !== room.round.currentTurnSeat)
        return actions;
    actions.push('ME_VOY_AL_MAZO');
    actions.push('PLAY_CARD');
    if (canInitiateTantos(room, seat)) {
        if (!room.withFlor || !seatHasFlor(room, seat.seat)) {
            actions.push('ENVIDO', 'REAL_ENVIDO', 'FALTA_ENVIDO');
        }
    }
    if (canSingFlor(room, seat))
        actions.push('FLOR');
    if (room.trucoStake === 1 && room.trucoLastRaiserTeam == null)
        actions.push('TRUCO');
    else if (room.trucoStake === 2 && room.trucoLastRaiserTeam !== seat.team)
        actions.push('RETRUCO');
    else if (room.trucoStake === 3 && room.trucoLastRaiserTeam !== seat.team)
        actions.push('VALE_4');
    return actions;
}
function serializePending(room) {
    if (!room.pendingCall)
        return null;
    return {
        kind: room.pendingCall.kind,
        callType: room.pendingCall.callType,
        callerTeam: room.pendingCall.callerTeam,
        responderTeam: room.pendingCall.responderTeam,
        callerSeat: room.pendingCall.callerSeat
    };
}
function buildState(room, mySeat, canReadChat) {
    const round = room.round;
    return {
        roomId: room.roomId,
        phase: room.phase,
        tantoResult: room.round?.isFinished || room.phase === 'MATCH_OVER' ? room.tantoResult || null : null,
        tantoRevealAt: room.tantoRevealAt || null,
        teammateChoice: room.phase === 'CHOOSING_TEAMMATE' ? {
            paused: !room.teammateDeadline,
            waitSeconds: room.choiceWaitingSince == null ? undefined : Math.ceil(creatorWaitLeft(room) / 1000),
            secondsLeft: Math.max(0, Math.ceil((room.teammateDeadline
                ? room.teammateDeadline - Date.now() : room.choiceRemaining ?? TEAM_CHOICE_MS) / 1000)),
            canChoose: canReadChat && mySeat.userId === room.creatorId
        } : null,
        targetPoints: room.targetPoints,
        withFlor: room.withFlor,
        betAmount: room.betAmount,
        payout: (0, userService_1.calculateTeamMatchPayout)(room.betAmount),
        settlement: room.settlementSummary || null,
        matchWinnerTeam: room.matchWinnerTeam || null,
        turnTimer: (() => {
            const context = getTeamTimerContext(room);
            if (!context)
                return null;
            const secondsLeft = room.turnDeadline
                ? Math.max(0, Math.ceil((room.turnDeadline - Date.now()) / 1000))
                : (room.pausedTurnMs != null ? Math.max(0, Math.ceil(room.pausedTurnMs / 1000)) : 30);
            return {
                contextKey: context.key,
                seat: context.seat,
                team: context.team,
                label: context.label,
                deadline: room.turnDeadline || null,
                secondsLeft,
                paused: disconnectedPlayers(room).length > 0
            };
        })(),
        disconnectGrace: teamDisconnectSnapshot(room),
        scores: { A: room.scoreA, B: room.scoreB },
        manoSeat: room.manoSeat,
        mySeat: mySeat.seat,
        myTeam: mySeat.team,
        transitioning: room.transitioning,
        pendingCall: serializePending(room),
        trucoStake: room.trucoStake,
        envidoChain: room.envidoChain,
        florChain: room.florChain,
        envidoDeclaration: room.envidoDeclarationActive ? {
            active: true,
            kind: room.florDeclarationActive ? 'FLOR' : 'ENVIDO',
            order: room.envidoDeclarationOrder,
            index: room.envidoDeclarationIndex,
            currentSeat: room.envidoSonBuenasSeat ?? room.envidoDeclarationOrder[room.envidoDeclarationIndex] ?? null,
            bestScore: room.envidoWinningScore,
            bestSeat: room.envidoWinningSeat,
            sonBuenasSeat: room.envidoSonBuenasSeat,
            acceptedPoints: room.envidoAcceptedPoints,
            declarations: room.envidoDeclarations
        } : null,
        players: room.players.map(p => ({
            seat: p.seat,
            userId: p.userId,
            team: p.team,
            connected: p.connected,
            avatar: null
        })),
        round: round ? {
            currentTurnSeat: round.currentTurnSeat,
            currentTrickIndex: round.currentTrickIndex,
            trickWinners: round.trickWinners,
            trickWinnerSeats: round.trickWinnerSeats,
            myCards: round.getPlayerBySeat(mySeat.seat)?.cards || [],
            myEnvidoScore: (0, trucoEngine_1.calculateEnvido)(getRoundCards(room, mySeat.seat)),
            myFlorScore: (0, trucoEngine_1.calculateFlor)(getRoundCards(room, mySeat.seat)),
            cardCounts: round.players.map(p => ({ seat: p.seat, count: p.cards.length })),
            cardsPlayed: round.players.map(p => ({ seat: p.seat, cards: p.cardsPlayed })),
            envidoResolved: round.envidoResolved,
            florResolved: round.florResolved,
            isFinished: round.isFinished,
            winnerTeam: round.winnerTeam
        } : null,
        availableActions: availableActions(room, mySeat),
        logs: room.logs.slice(-120),
        teamChat: (canReadChat && room.phase === 'PLAYING' ? room.teamChats[mySeat.team] : []).slice(-30).map(msg => ({
            id: msg.id,
            fromSeat: msg.fromSeat,
            fromUserId: msg.fromUserId,
            text: msg.text,
            at: msg.at,
            mine: msg.fromSeat === mySeat.seat
        }))
    };
}
function sendRoomState(io, room) {
    if (room.phase === 'MATCH_OVER') {
        room.teamChats.A.length = 0;
        room.teamChats.B.length = 0;
    }
    syncTeamTurnTimer(io, room);
    for (const player of room.players) {
        if (player.socketId && player.connected) {
            const recipient = io.sockets.sockets.get(player.socketId);
            const canReadChat = String(recipient?.data.tournamentUser || '').toLowerCase() === player.userId.toLowerCase();
            io.to(player.socketId).emit('team_state', buildState(room, player, canReadChat));
        }
    }
}
function scheduleReturnAllToTeamLobby(io, room) {
    if (room.finishLobbyTimer)
        return;
    room.finishLobbyTimer = setTimeout(() => {
        room.finishLobbyTimer = undefined;
        if (teamRooms.get(room.roomId) !== room || room.phase !== 'MATCH_OVER' || !room.settlementComplete)
            return;
        io.to(room.roomId).emit('team_match_return_to_lobby', {
            roomId: room.roomId,
            winnerTeam: room.matchWinnerTeam || null
        });
        teamRooms.delete(room.roomId);
        io.in(room.roomId).socketsLeave(room.roomId);
        broadcastTables(io);
    }, room.tantoResult ? TEAM_TANTOS_MS + (room.tantoRevealAt ? TEAM_LAST_CARD_MS : 0) : 1800);
}
async function settleTeamFinancials(io, room, winnerTeam, reason) {
    if (room.settlementComplete || room.settlementInProgress)
        return;
    const payout = (0, userService_1.calculateTeamMatchPayout)(room.betAmount);
    if (room.betAmount <= 0) {
        room.settlementComplete = true;
        room.settlementSummary = {
            winnerTeam,
            grossPot: 0,
            rakeAmount: 0,
            winnerPrizeTotal: 0,
            winnerPrizes: [0, 0],
            winnerUsernames: room.players.filter(p => p.team === winnerTeam).map(p => p.userId)
        };
        releaseTeamRoomPresence(room);
        sendRoomState(io, room);
        scheduleReturnAllToTeamLobby(io, room);
        return;
    }
    if (room.players.length !== 4) {
        roomLog(room, '⚠️ No se pudo liquidar la mesa: faltan jugadores.');
        io.to(room.roomId).emit('team_error', { message: 'La liquidación quedó protegida porque faltan jugadores en la mesa.' });
        return;
    }
    room.settlementInProgress = true;
    const winners = room.players.filter(p => p.team === winnerTeam).sort((a, b) => a.seat - b.seat);
    const losers = room.players.filter(p => p.team !== winnerTeam).sort((a, b) => a.seat - b.seat);
    const result = await (0, userService_1.settleTeamMatchOnce)({
        roomId: room.roomId,
        winnerTeam,
        winnerUsernames: winners.map(p => p.userId),
        loserUsernames: losers.map(p => p.userId),
        entries: room.players.map(p => ({ username: p.userId, entryToken: p.entryToken })),
        betPerPlayer: room.betAmount,
        finishReason: reason
    });
    room.settlementInProgress = false;
    if (!result.success || !result.settlement) {
        roomLog(room, `⚠️ Liquidación 2v2 pendiente: ${result.message || 'error desconocido'}`);
        io.to(room.roomId).emit('team_error', {
            message: result.message || 'No se pudo liquidar la partida 2v2. El pago quedó protegido.'
        });
        sendRoomState(io, room);
        return;
    }
    const settlement = result.settlement;
    room.settlementComplete = true;
    room.settlementSummary = {
        winnerTeam,
        grossPot: settlement.grossPot,
        rakeAmount: settlement.rakeAmount,
        winnerPrizeTotal: settlement.winnerPrizeTotal,
        winnerPrizes: settlement.winnerPrizes,
        winnerUsernames: settlement.winnerUsernames
    };
    releaseTeamRoomPresence(room);
    const prizesText = settlement.winnerPrizes[0] === settlement.winnerPrizes[1]
        ? `${settlement.winnerPrizes[0]} fichas para cada ganador`
        : `${settlement.winnerPrizes[0]} y ${settlement.winnerPrizes[1]} fichas`;
    roomLog(room, `💰 Pozo ${settlement.grossPot} · Rake 7%: ${settlement.rakeAmount} · ${prizesText}.`);
    sendRoomState(io, room);
    scheduleReturnAllToTeamLobby(io, room);
}
function availableRooms() {
    return Array.from(teamRooms.values())
        .filter(room => room.phase === 'WAITING' && room.players.length < 4)
        .map(room => ({
        roomId: room.roomId,
        creatorId: room.creatorId,
        players: room.players.map(p => ({ seat: p.seat, userId: p.userId, team: p.team })),
        playerCount: room.players.length,
        targetPoints: room.targetPoints,
        withFlor: room.withFlor,
        betAmount: room.betAmount,
        payout: (0, userService_1.calculateTeamMatchPayout)(room.betAmount),
        hasPassword: !!room.privateAccess
    }));
}
function broadcastTables(io) {
    io.emit('team_update_tables', availableRooms());
}
function resetBids(room) {
    room.tantoResult = undefined;
    room.tantoRevealAt = undefined;
    room.pendingCall = null;
    room.suspendedTruco = null;
    room.trucoStake = 1;
    room.trucoLastRaiserTeam = null;
    room.envidoChain = [];
    room.envidoDeclarationActive = false;
    room.envidoDeclarationOrder = [];
    room.envidoDeclarationIndex = 0;
    room.envidoAcceptedPoints = 0;
    room.envidoWinningSeat = null;
    room.envidoWinningScore = null;
    room.envidoSonBuenasSeat = null;
    room.envidoDeclarations = [];
    room.florChain = [];
    room.soloFlorSingers = [];
    room.florDeclarationActive = false;
}
function startRound(io, room) {
    if (room.players.length !== 4)
        return;
    if (room.transitionTimer)
        clearTimeout(room.transitionTimer);
    room.transitioning = false;
    resetBids(room);
    const ids = [0, 1, 2, 3].map(seat => getSeat(room, seat).userId);
    room.round = new teamTrucoGame_1.TeamTrucoRound(ids, room.manoSeat, room.targetPoints, room.withFlor);
    roomLog(room, `🃏 Nueva mano. Mano: ${getSeat(room, room.manoSeat)?.userId}.`);
    roomLog(room, `➡️ Turno inicial: ${getSeat(room, room.round.currentTurnSeat)?.userId}.`);
    roomLog(room, `📊 Marcador: Equipo A ${room.scoreA} - ${room.scoreB} Equipo B.`);
    sendRoomState(io, room);
}
function finishMatchOrScheduleNext(io, room, winnerTeam, points, reason) {
    if (!room.round || room.transitioning)
        return;
    room.tantoRevealAt = room.tantoResult ? Date.now() + TEAM_LAST_CARD_MS : undefined;
    room.round.isFinished = true;
    room.round.winnerTeam = winnerTeam;
    addScore(room, winnerTeam, Math.max(1, points));
    room.pendingCall = null;
    room.suspendedTruco = null;
    roomLog(room, `🏆 Equipo ${winnerTeam} gana ${Math.max(1, points)} punto(s) (${reason}).`);
    roomLog(room, `📊 Marcador: Equipo A ${room.scoreA} - ${room.scoreB} Equipo B.`);
    if (scoreFor(room, winnerTeam) >= room.targetPoints) {
        room.phase = 'MATCH_OVER';
        room.transitioning = false;
        room.matchWinnerTeam = winnerTeam;
        roomLog(room, `🎉 Equipo ${winnerTeam} ganó el partido ${room.scoreA} a ${room.scoreB}.`);
        sendRoomState(io, room);
        void settleTeamFinancials(io, room, winnerTeam, `SCORE_${reason}`);
        return;
    }
    room.transitioning = true;
    sendRoomState(io, room);
    room.manoSeat = (room.manoSeat + 1) % 4;
    room.transitionTimer = setTimeout(() => startRound(io, room), room.tantoResult ? TEAM_TANTOS_MS + (room.tantoRevealAt ? TEAM_LAST_CARD_MS : 0) : 1800);
}
function resumeSuspendedTruco(room) {
    if (room.suspendedTruco && room.phase === 'PLAYING' && !room.transitioning) {
        room.pendingCall = room.suspendedTruco;
        room.suspendedTruco = null;
        roomLog(room, `↩️ Se retoma ${formatCall(room.pendingCall.callType)}.`);
    }
}
function emitRoomAudio(io, room, file) {
    io.to(room.roomId).emit('team_audio', { file });
}
function emitCallAudio(io, room, callType) {
    const audioByCall = {
        TRUCO: 'truco.mp3',
        RETRUCO: 'retruco.mp3',
        VALE_4: 'vale 4.mp3',
        ENVIDO: 'envido.mp3',
        REAL_ENVIDO: 'real envido.mp3',
        FALTA_ENVIDO: 'falta envido.mp3',
        FLOR: 'flor.mp3',
        CONTRAFLOR: 'contraflor.mp3',
        CONTRAFLOR_AL_JUEGO: 'contraflor al juego.mp3',
        QUIERO_TRUCO: 'quiero.mp3',
        QUIERO_ENVIDO: 'quiero.mp3',
        QUIERO_FLOR: 'quiero.mp3',
        CON_FLOR_ME_ACHICO: 'con_flor_me_achico.mp3',
        NO_QUIERO_TRUCO: 'no quiero.mp3',
        NO_QUIERO_ENVIDO: 'no quiero.mp3',
        NO_QUIERO_FLOR: 'no quiero.mp3',
        ME_VOY_AL_MAZO: 'me voy al mazo.mp3',
        SON_BUENAS_ENVIDO: 'son buenas.mp3'
    };
    const file = audioByCall[callType];
    if (file)
        emitRoomAudio(io, room, file);
}
function startEnvidoDeclarations(io, room) {
    if (!room.round || !room.pendingCall || room.pendingCall.kind !== 'ENVIDO')
        return;
    const points = envidoPoints(room);
    const bestA = bestEnvidoForTeam(room, 'A');
    const bestB = bestEnvidoForTeam(room, 'B');
    const manoOrder = seatOrderFrom(room.manoSeat);
    const declarationOrder = [bestA.seat, bestB.seat]
        .sort((a, b) => manoOrder.indexOf(a) - manoOrder.indexOf(b));
    room.pendingCall = null;
    room.envidoDeclarationActive = true;
    room.envidoDeclarationOrder = declarationOrder;
    room.envidoDeclarationIndex = 0;
    room.envidoAcceptedPoints = points.accepted;
    room.envidoWinningSeat = null;
    room.envidoWinningScore = null;
    room.envidoSonBuenasSeat = null;
    room.envidoDeclarations = [];
    const firstSeat = declarationOrder[0];
    const secondSeat = declarationOrder[1];
    roomLog(room, `✅ Envido querido. Solo canta el mejor Envido de cada equipo.`);
    roomLog(room, `🪙 Equipo A: ${bestA.userId} (${bestA.score}) · Equipo B: ${bestB.userId} (${bestB.score}).`);
    roomLog(room, `🗣️ Orden por mano: primero ${getSeat(room, firstSeat)?.userId || `J${firstSeat + 1}`}, luego ${getSeat(room, secondSeat)?.userId || `J${secondSeat + 1}`}.`);
    sendRoomState(io, room);
}
function finishEnvidoDeclarations(io, room) {
    if (!room.round || room.envidoWinningSeat == null || room.envidoWinningScore == null)
        return;
    const winnerSeat = getSeat(room, room.envidoWinningSeat);
    if (!winnerSeat)
        return;
    const winnerTeam = winnerSeat.team;
    const points = Math.max(1, room.envidoAcceptedPoints);
    addScore(room, winnerTeam, points);
    room.round.envidoResolved = true;
    room.envidoDeclarationActive = false;
    room.envidoSonBuenasSeat = null;
    const originalCards = getRoundCards(room, winnerSeat.seat);
    const { envidoCards } = (0, trucoEngine_1.getEnvidoDetails)(originalCards);
    room.tantoResult = { kind: 'Envido', player: winnerSeat.userId, score: room.envidoWinningScore, cards: (envidoCards.length === 2 ? envidoCards : originalCards).map(card => card.id) };
    roomLog(room, `🪙 ${winnerSeat.userId} ganó el Envido con ${room.envidoWinningScore}. Equipo ${winnerTeam} +${points}.`);
    roomLog(room, `📊 Marcador: Equipo A ${room.scoreA} - ${room.scoreB} Equipo B.`);
    if (scoreFor(room, winnerTeam) >= room.targetPoints) {
        room.phase = 'MATCH_OVER';
        room.matchWinnerTeam = winnerTeam;
        roomLog(room, `🎉 Equipo ${winnerTeam} ganó el partido por tantos.`);
        sendRoomState(io, room);
        void settleTeamFinancials(io, room, winnerTeam, 'SCORE_ENVIDO');
        return;
    }
    resumeSuspendedTruco(room);
    sendRoomState(io, room);
}
function handleEnvidoDeclaration(io, socket, room, seat, callType) {
    if (!room.round || !room.envidoDeclarationActive)
        return;
    const currentSeat = room.envidoDeclarationOrder[room.envidoDeclarationIndex];
    if (seat.seat !== currentSeat) {
        return socket.emit('team_error', { message: 'Todavía no es tu turno para cantar los puntos.' });
    }
    const score = (0, trucoEngine_1.calculateEnvido)(getRoundCards(room, seat.seat));
    const best = room.envidoWinningScore;
    const canBeat = best == null || score > best;
    if (canBeat && callType !== 'CANTAR_ENVIDO') {
        return socket.emit('team_error', { message: `Tenés ${score}. Debés cantar tus puntos.` });
    }
    if (!canBeat && callType !== 'SON_BUENAS_ENVIDO') {
        return socket.emit('team_error', { message: `Ya cantaron ${best}. Corresponde Son buenas.` });
    }
    // Si el segundo mejor Envido no supera al primero, él mismo dice "Son buenas".
    if (callType === 'SON_BUENAS_ENVIDO') {
        room.envidoDeclarations.push({ seat: seat.seat, userId: seat.userId, score: null, sonBuenas: true });
        roomLog(room, `🤝 ${seat.userId}: SON BUENAS.`);
        emitCallAudio(io, room, 'SON_BUENAS_ENVIDO');
        return finishEnvidoDeclarations(io, room);
    }
    room.envidoWinningScore = score;
    room.envidoWinningSeat = seat.seat;
    room.envidoDeclarations.push({ seat: seat.seat, userId: seat.userId, score, sonBuenas: false });
    roomLog(room, `🗣️ ${seat.userId} cantó ${score} de Envido.`);
    if (score === 0)
        emitRoomAudio(io, room, 'cero.mp3');
    else if (score >= 1 && score <= 38)
        emitRoomAudio(io, room, `${score}.mp3`);
    if (room.envidoDeclarationIndex === 0) {
        room.envidoDeclarationIndex = 1;
        const nextSeat = room.envidoDeclarationOrder[1];
        roomLog(room, `➡️ Ahora responde ${getSeat(room, nextSeat)?.userId || `J${nextSeat + 1}`}, mejor Envido del otro equipo.`);
        return sendRoomState(io, room);
    }
    // Si el segundo jugador supera al primero, el Envido termina inmediatamente.
    // No se vuelve a pedir "Son buenas" al jugador que ya había cantado.
    roomLog(room, `✅ ${seat.userId} superó el canto anterior con ${score}. Se resuelve el Envido.`);
    return finishEnvidoDeclarations(io, room);
}
function resolveEnvido(io, room, accepted) {
    if (!room.round || !room.pendingCall || room.pendingCall.kind !== 'ENVIDO')
        return;
    const pending = room.pendingCall;
    const points = envidoPoints(room);
    if (accepted) {
        return startEnvidoDeclarations(io, room);
    }
    const winnerTeam = pending.callerTeam;
    addScore(room, winnerTeam, points.declined);
    room.round.envidoResolved = true;
    room.pendingCall = null;
    roomLog(room, `❌ Envido no querido. Equipo ${winnerTeam} +${points.declined}.`);
    roomLog(room, `📊 Marcador: Equipo A ${room.scoreA} - ${room.scoreB} Equipo B.`);
    if (scoreFor(room, winnerTeam) >= room.targetPoints) {
        room.phase = 'MATCH_OVER';
        room.matchWinnerTeam = winnerTeam;
        roomLog(room, `🎉 Equipo ${winnerTeam} ganó el partido por tantos.`);
        sendRoomState(io, room);
        void settleTeamFinancials(io, room, winnerTeam, 'SCORE_ENVIDO');
        return;
    }
    resumeSuspendedTruco(room);
    sendRoomState(io, room);
}
function declareContestedFlor(io, room, seat, timedOut = false) {
    if (!room.florDeclarationActive || room.envidoDeclarationOrder[room.envidoDeclarationIndex] !== seat.seat)
        return;
    const score = (0, trucoEngine_1.calculateFlor)(getRoundCards(room, seat.seat));
    room.envidoDeclarations.push({ seat: seat.seat, userId: seat.userId, score, sonBuenas: false });
    if (room.envidoWinningScore == null || score > room.envidoWinningScore) {
        room.envidoWinningScore = score;
        room.envidoWinningSeat = seat.seat;
    }
    roomLog(room, `${timedOut ? '⏱️ Tiempo agotado: ' : '🌸 '}${seat.userId} cantó ${score} de Flor.`);
    if (score >= 20 && score <= 38)
        emitRoomAudio(io, room, `${score}.mp3`);
    if (++room.envidoDeclarationIndex < room.envidoDeclarationOrder.length)
        return sendRoomState(io, room);
    room.florDeclarationActive = false;
    room.envidoDeclarationActive = false;
    resolveFlor(io, room, true, true);
}
function resolveFlor(io, room, accepted, declared = false) {
    if (!room.round || !room.pendingCall || room.pendingCall.kind !== 'FLOR')
        return;
    const pending = room.pendingCall;
    if (accepted && !declared && room.players.filter(p => seatHasFlor(room, p.seat)).length === 3) {
        const a = bestFlorForTeam(room, 'A');
        const b = bestFlorForTeam(room, 'B');
        if (a && b) {
            const order = seatOrderFrom(room.manoSeat);
            room.envidoDeclarationOrder = [a.seat, b.seat].sort((x, y) => order.indexOf(x) - order.indexOf(y));
            room.envidoDeclarationIndex = 0;
            room.envidoSonBuenasSeat = null;
            room.envidoWinningScore = null;
            room.envidoWinningSeat = null;
            room.envidoDeclarations = [];
            room.envidoDeclarationActive = true;
            room.florDeclarationActive = true;
            room.envidoAcceptedPoints = florPoints(room, true);
            return sendRoomState(io, room);
        }
    }
    const points = florPoints(room, accepted);
    let winnerTeam;
    let detail = '';
    let winnerFlor = null;
    if (!accepted) {
        winnerTeam = pending.callerTeam;
        detail = `no querida → Equipo ${winnerTeam} +${points}`;
    }
    else {
        const a = bestFlorForTeam(room, 'A');
        const b = bestFlorForTeam(room, 'B');
        if (!a || !b) {
            winnerTeam = a ? 'A' : 'B';
            winnerFlor = a || b;
            detail = `única flor válida → Equipo ${winnerTeam} +${points}`;
        }
        else {
            winnerTeam = chooseByMano(room, a, b);
            winnerFlor = winnerTeam === 'A' ? a : b;
            detail = `${a.userId} ${a.score} / ${b.userId} ${b.score} → Equipo ${winnerTeam} +${points}`;
        }
    }
    addScore(room, winnerTeam, points);
    room.round.florResolved = true;
    room.round.envidoResolved = true;
    room.pendingCall = null;
    const florSeat = winnerFlor?.seat ?? (!accepted ? pending.callerSeat : null);
    const florPlayer = florSeat == null ? undefined : getSeat(room, florSeat);
    const florCards = florPlayer ? getRoundCards(room, florPlayer.seat) : [];
    room.tantoResult = florPlayer ? {
        kind: 'Flor', player: florPlayer.userId, score: (0, trucoEngine_1.calculateFlor)(florCards), cards: florCards.map(card => card.id)
    } : undefined;
    roomLog(room, `🌸 Flor ${detail}.`);
    if (scoreFor(room, winnerTeam) >= room.targetPoints) {
        room.phase = 'MATCH_OVER';
        room.matchWinnerTeam = winnerTeam;
        roomLog(room, `🎉 Equipo ${winnerTeam} ganó el partido por Flor.`);
        sendRoomState(io, room);
        void settleTeamFinancials(io, room, winnerTeam, 'SCORE_FLOR');
        return;
    }
    resumeSuspendedTruco(room);
    sendRoomState(io, room);
}
function startFlorCall(io, room, seat) {
    if (!room.round || !canSingFlor(room, seat))
        return;
    // La Flor puede interrumpir un Truco pendiente y anula cualquier Envido pendiente.
    // Si había Truco, se guarda para retomarlo cuando termine la Flor.
    if (room.pendingCall?.kind === 'TRUCO') {
        room.suspendedTruco = room.pendingCall;
        room.pendingCall = null;
    }
    if (room.pendingCall?.kind === 'ENVIDO') {
        room.pendingCall = null;
        room.envidoChain = [];
    }
    room.round.envidoResolved = true;
    room.florChain = ['FLOR'];
    if (!teamHasFlor(room, otherTeam(seat.team))) {
        room.round.florResolved = true;
        (room.soloFlorSingers ||= []).push(seat.seat);
        addScore(room, seat.team, 3);
        const florCards = getRoundCards(room, seat.seat);
        const florScore = (0, trucoEngine_1.calculateFlor)(florCards);
        if (!room.tantoResult || florScore > room.tantoResult.score) {
            room.tantoResult = { kind: 'Flor', player: seat.userId, score: florScore, cards: florCards.map(card => card.id) };
        }
        roomLog(room, `🌸 ${seat.userId} cantó Flor. Equipo ${seat.team} +3.`);
        emitCallAudio(io, room, 'FLOR');
        if (scoreFor(room, seat.team) >= room.targetPoints) {
            room.phase = 'MATCH_OVER';
            room.matchWinnerTeam = seat.team;
            roomLog(room, `🎉 Equipo ${seat.team} ganó el partido por Flor.`);
        }
        resumeSuspendedTruco(room);
        sendRoomState(io, room);
        if (room.phase === 'MATCH_OVER')
            void settleTeamFinancials(io, room, seat.team, 'SCORE_FLOR');
        return;
    }
    room.pendingCall = {
        kind: 'FLOR', callType: 'FLOR', callerSeat: seat.seat,
        callerTeam: seat.team, responderTeam: otherTeam(seat.team)
    };
    roomLog(room, `🌸 ${seat.userId} cantó FLOR.`);
    emitCallAudio(io, room, 'FLOR');
    sendRoomState(io, room);
}
function startEnvidoCall(io, room, seat, callType) {
    if (!room.round)
        return;
    if (room.pendingCall?.kind === 'TRUCO') {
        room.suspendedTruco = room.pendingCall;
        room.pendingCall = null;
    }
    room.envidoChain.push(callType);
    room.pendingCall = {
        kind: 'ENVIDO', callType, callerSeat: seat.seat,
        callerTeam: seat.team, responderTeam: otherTeam(seat.team)
    };
    roomLog(room, `🗣️ ${seat.userId} cantó ${formatCall(callType)}.`);
    emitCallAudio(io, room, callType);
    sendRoomState(io, room);
}
function startTrucoCall(io, room, seat, callType) {
    const proposedStake = callType === 'TRUCO' ? 2 : callType === 'RETRUCO' ? 3 : 4;
    // Una subida como respuesta acepta implícitamente la anterior y vuelve a subir.
    if (room.pendingCall?.kind === 'TRUCO') {
        const previous = room.pendingCall;
        room.trucoStake = previous.proposedStake;
        room.trucoLastRaiserTeam = previous.callerTeam;
    }
    const previousStake = room.trucoStake;
    room.pendingCall = {
        kind: 'TRUCO', callType, callerSeat: seat.seat,
        callerTeam: seat.team, responderTeam: otherTeam(seat.team),
        proposedStake, previousStake
    };
    roomLog(room, `🔥 ${seat.userId} cantó ${formatCall(callType)}.`);
    emitCallAudio(io, room, callType);
    sendRoomState(io, room);
}
function handleCall(io, socket, room, seat, callType) {
    if (!room.round)
        return;
    const allowed = availableActions(room, seat);
    if (!allowed.includes(callType)) {
        return socket.emit('team_error', { message: 'Esa acción no está habilitada en este momento.' });
    }
    if (callType === 'ME_VOY_AL_MAZO') {
        emitCallAudio(io, room, callType);
        // En 2 vs 2 no alcanza con mirar si ya se jugó alguna carta.
        // Si al irse al mazo el equipo rival todavía tenía un jugador que no había
        // jugado su primera carta, ese jugador conservaba la posibilidad de cantar
        // Envido. En ese caso se suma 1 punto de Envido no cantado al valor del Truco.
        const uncalledEnvidoPoint = opponentStillHadEnvidoOpportunity(room, seat.team) ? 1 : 0;
        const foldPoints = room.trucoStake + uncalledEnvidoPoint;
        return finishMatchOrScheduleNext(io, room, otherTeam(seat.team), foldPoints, `${seat.userId} se fue al mazo${uncalledEnvidoPoint ? ' con Envido todavía disponible para el equipo rival' : ''}`);
    }
    if (callType === 'CANTAR_FLOR')
        return declareContestedFlor(io, room, seat);
    if (callType === 'CANTAR_ENVIDO' || callType === 'SON_BUENAS_ENVIDO') {
        return handleEnvidoDeclaration(io, socket, room, seat, callType);
    }
    if (callType === 'QUIERO_TRUCO' && room.pendingCall?.kind === 'TRUCO') {
        const pending = room.pendingCall;
        room.trucoStake = pending.proposedStake;
        room.trucoLastRaiserTeam = pending.callerTeam;
        room.round.trucoPointsAtStake = room.trucoStake;
        room.pendingCall = null;
        room.round.envidoResolved = true;
        room.round.florResolved = true;
        roomLog(room, `✅ Equipo ${seat.team} quiso ${formatCall(pending.callType)}. Vale ${room.trucoStake}.`);
        emitCallAudio(io, room, callType);
        return sendRoomState(io, room);
    }
    if (callType === 'NO_QUIERO_TRUCO' && room.pendingCall?.kind === 'TRUCO') {
        const pending = room.pendingCall;
        room.pendingCall = null;
        emitCallAudio(io, room, callType);
        return finishMatchOrScheduleNext(io, room, pending.callerTeam, pending.previousStake, `${formatCall(pending.callType)} no querido`);
    }
    if (callType === 'TRUCO' || callType === 'RETRUCO' || callType === 'VALE_4') {
        return startTrucoCall(io, room, seat, callType);
    }
    if (callType === 'QUIERO_ENVIDO') {
        emitCallAudio(io, room, callType);
        return resolveEnvido(io, room, true);
    }
    if (callType === 'NO_QUIERO_ENVIDO') {
        emitCallAudio(io, room, callType);
        return resolveEnvido(io, room, false);
    }
    if (callType === 'ENVIDO' || callType === 'REAL_ENVIDO' || callType === 'FALTA_ENVIDO') {
        if (room.pendingCall?.kind === 'ENVIDO') {
            room.envidoChain.push(callType);
            room.pendingCall = {
                kind: 'ENVIDO', callType: callType, callerSeat: seat.seat,
                callerTeam: seat.team, responderTeam: otherTeam(seat.team)
            };
            roomLog(room, `🗣️ ${seat.userId} subió a ${formatCall(callType)}.`);
            emitCallAudio(io, room, callType);
            return sendRoomState(io, room);
        }
        return startEnvidoCall(io, room, seat, callType);
    }
    if (callType === 'FLOR')
        return startFlorCall(io, room, seat);
    if (callType === 'CON_FLOR_ME_ACHICO') {
        emitCallAudio(io, room, callType);
        return resolveFlor(io, room, false);
    }
    if (callType === 'QUIERO_FLOR') {
        emitCallAudio(io, room, callType);
        return resolveFlor(io, room, true);
    }
    if (callType === 'NO_QUIERO_FLOR') {
        emitCallAudio(io, room, callType);
        return resolveFlor(io, room, false);
    }
    if ((callType === 'CONTRAFLOR' || callType === 'CONTRAFLOR_AL_JUEGO') && room.pendingCall?.kind === 'FLOR') {
        room.florChain.push(callType);
        room.pendingCall = {
            kind: 'FLOR', callType: callType, callerSeat: seat.seat,
            callerTeam: seat.team, responderTeam: otherTeam(seat.team)
        };
        roomLog(room, `🌸 ${seat.userId} cantó ${formatCall(callType)}.`);
        emitCallAudio(io, room, callType);
        return sendRoomState(io, room);
    }
}
// Las ausencias comparten un único máximo por mesa completa.
function creatorWaitLeft(room, now = Date.now()) {
    const elapsed = room.choiceWaitingSince == null ? 0 : Math.max(0, now - room.choiceWaitingSince);
    return Math.max(0, (room.choiceWaitLeft ?? TEAM_CREATOR_WAIT_MS) - elapsed);
}
// El creador puede estar en WhatsApp aunque Socket.IO siga conectado.
function pauseChoice(io, room) {
    if (room.phase !== 'CHOOSING_TEAMMATE' || room.choiceWaitingSince != null)
        return;
    const now = Date.now();
    room.choiceRemaining = room.teammateDeadline ? room.teammateDeadline - now : TEAM_CHOICE_MS;
    if (room.choiceRemaining <= 0)
        return beginTeamMatch(io, room);
    clearTimeout(room.teammateTimer);
    clearTimeout(room.choicePresenceTimer);
    room.teammateDeadline = undefined;
    room.choiceWaitingSince = now;
    room.teammateTimer = setTimeout(() => beginTeamMatch(io, room), creatorWaitLeft(room, now));
}
function resumeChoice(io, room) {
    const starting = room.choiceWaitingSince != null;
    if (starting) {
        const now = Date.now();
        room.choiceWaitLeft = creatorWaitLeft(room, now);
        if (!room.choiceWaitLeft)
            return beginTeamMatch(io, room);
        clearTimeout(room.teammateTimer);
        room.choiceWaitingSince = undefined;
        room.teammateDeadline = now + room.choiceRemaining;
        room.teammateTimer = setTimeout(() => beginTeamMatch(io, room), room.choiceRemaining);
    }
    // Si el navegador se suspende sin avisar, dejar de descontar tiempo.
    clearTimeout(room.choicePresenceTimer);
    room.choicePresenceTimer = setTimeout(() => {
        if (room.phase !== 'CHOOSING_TEAMMATE')
            return;
        pauseChoice(io, room);
        sendRoomState(io, room);
    }, 10000);
    if (starting)
        sendRoomState(io, room);
}
function beginTeamMatch(io, room, teammate) {
    if (teamRooms.get(room.roomId) !== room || room.phase !== 'CHOOSING_TEAMMATE' || room.players.length !== 4)
        return;
    if (room.teammateTimer)
        clearTimeout(room.teammateTimer);
    clearTimeout(room.choicePresenceTimer);
    room.choicePresenceTimer = undefined;
    room.choiceRemaining = undefined;
    room.choiceWaitLeft = undefined;
    room.choiceWaitingSince = undefined;
    room.teammateTimer = undefined;
    room.teammateDeadline = undefined;
    const original = getSeat(room, 2);
    if (teammate && teammate !== original) {
        original.seat = teammate.seat;
        teammate.seat = 2;
        original.team = (0, teamTrucoGame_1.teamForSeat)(original.seat);
        teammate.team = (0, teamTrucoGame_1.teamForSeat)(teammate.seat);
    }
    room.players.sort((a, b) => a.seat - b.seat);
    room.phase = 'PLAYING';
    const payout = (0, userService_1.calculateTeamMatchPayout)(room.betAmount);
    roomLog(room, `👥 Equipo A: ${room.players[0].userId} y ${room.players[2].userId} · Equipo B: ${room.players[1].userId} y ${room.players[3].userId}.`);
    roomLog(room, room.betAmount > 0
        ? `🎮 Mesa completa. Pozo ${payout.grossPot} fichas · rake 7% ${payout.rakeAmount} · premio equipo ${payout.winnerPrizeTotal}.`
        : '🎮 Mesa completa. Comienza el partido 2 vs 2 gratis.');
    startRound(io, room);
    for (const player of disconnectedPlayers(room))
        startTeamDisconnectGrace(io, room, player);
    if (disconnectedPlayers(room).length)
        sendRoomState(io, room);
    broadcastTables(io);
}
function setupTeamSocketEvents(io) {
    io.on('connection', (socket) => {
        socket.on('team_request_tables', () => socket.emit('team_update_tables', availableRooms()));
        socket.on('team_create_room', async ({ userId, targetPoints, withFlor, betAmount, password }) => {
            const cleanUser = String(userId || '').trim();
            const userKey = cleanUser.toLowerCase();
            if (!cleanUser)
                return socket.emit('team_error', { message: 'Ingresá un usuario para crear la mesa.' });
            const requestedBet = Number(betAmount);
            if (!Number.isFinite(requestedBet) || requestedBet < 300) {
                return socket.emit('team_error', { message: 'El mínimo para jugar es de 300 fichas por jugador.' });
            }
            try {
                if (!(await (0, userService_1.userExistsFresh)(cleanUser))) {
                    socket.emit('team_session_invalid', { message: 'Tu cuenta ya no existe. Volvé a iniciar sesión.' });
                    return;
                }
            }
            catch {
                return socket.emit('team_error', { message: 'No se pudo validar tu cuenta. Intentá nuevamente.' });
            }
            if (pendingTeamCreations.has(userKey))
                return socket.emit('team_error', { message: 'La mesa ya se está creando. Esperá un instante.' });
            const already = Array.from(teamRooms.values()).find(r => r.phase !== 'MATCH_OVER' && getSeatByUser(r, cleanUser));
            if (already)
                return socket.emit('team_error', { message: `Ya estás en la mesa ${already.roomId}.` });
            const activePresence = (0, activeGameRegistry_1.getActiveGamePresence)(cleanUser);
            if (activePresence) {
                return socket.emit('team_error', {
                    message: activePresence.mode === '1v1'
                        ? 'Ya estás en una mesa 1 vs 1. Salí de esa mesa antes de crear una 2 vs 2.'
                        : 'Ya estás participando en otra mesa 2 vs 2.'
                });
            }
            let privateAccess;
            try {
                privateAccess = (0, privateTables_1.createTableAccess)(password, socket, cleanUser);
            }
            catch (e) {
                return socket.emit('team_error', { message: e.message });
            }
            const bet = Math.round(requestedBet);
            const roomId = makeRoomId();
            const entryToken = makeEntryToken();
            pendingTeamCreations.add(userKey);
            let claimed = false;
            let debitSucceeded = false;
            let roomStored = false;
            try {
                if (!(0, activeGameRegistry_1.claimActiveGame)(cleanUser, '2v2', roomId)) {
                    return socket.emit('team_error', { message: 'Ya estás participando en otra mesa.' });
                }
                claimed = true;
                const debit = await (0, userService_1.debitTeamRoomEntry)(roomId, cleanUser, bet, entryToken);
                if (!debit.success) {
                    (0, activeGameRegistry_1.releaseActiveGame)(cleanUser, '2v2', roomId);
                    claimed = false;
                    return socket.emit('team_error', { message: debit.message || 'Saldo insuficiente para crear la mesa.' });
                }
                debitSucceeded = true;
                const room = {
                    privateAccess,
                    roomId,
                    creatorId: cleanUser,
                    players: [{ seat: 0, userId: cleanUser, socketId: socket.id, connected: true, team: 'A', entryToken }],
                    targetPoints: Number(targetPoints) === 30 ? 30 : 15,
                    withFlor: withFlor === true || withFlor === 'true',
                    betAmount: bet,
                    settlementInProgress: false,
                    settlementComplete: false,
                    settlementSummary: null,
                    matchWinnerTeam: null,
                    turnTimerContext: null,
                    disconnectDeadlines: {},
                    scoreA: 0,
                    scoreB: 0,
                    manoSeat: 0,
                    phase: 'WAITING',
                    transitioning: false,
                    pendingCall: null,
                    suspendedTruco: null,
                    trucoStake: 1,
                    trucoLastRaiserTeam: null,
                    envidoChain: [],
                    envidoDeclarationActive: false,
                    envidoDeclarationOrder: [],
                    envidoDeclarationIndex: 0,
                    envidoAcceptedPoints: 0,
                    envidoWinningSeat: null,
                    envidoWinningScore: null,
                    envidoSonBuenasSeat: null,
                    envidoDeclarations: [],
                    florChain: [],
                    logs: [],
                    teamChats: { A: [], B: [] },
                    createdAt: Date.now()
                };
                roomLog(room, bet > 0
                    ? `🪑 ${cleanUser} creó la mesa 2 vs 2 por ${bet} fichas por jugador.`
                    : `🪑 ${cleanUser} creó la mesa 2 vs 2 gratis.`);
                teamRooms.set(roomId, room);
                roomStored = true;
                socket.join(roomId);
                socket.emit('team_room_joined', { roomId, balance: debit.balance });
                sendRoomState(io, room);
                broadcastTables(io);
            }
            catch (err) {
                if (debitSucceeded && !roomStored) {
                    try {
                        await (0, userService_1.refundTeamRoomEntry)(roomId, cleanUser, bet, entryToken);
                    }
                    catch { }
                }
                if (claimed && !roomStored)
                    (0, activeGameRegistry_1.releaseActiveGame)(cleanUser, '2v2', roomId);
                console.error('Error creando mesa 2v2:', err);
                socket.emit('team_error', { message: 'No se pudo crear la mesa 2v2.' });
            }
            finally {
                pendingTeamCreations.delete(userKey);
            }
        });
        socket.on('team_join_room', async ({ roomId, userId, password }) => {
            const room = teamRooms.get(String(roomId || ''));
            const cleanUser = String(userId || '').trim();
            if (!room || room.phase !== 'WAITING')
                return socket.emit('team_error', { message: 'La mesa ya no está disponible.' });
            if (!cleanUser)
                return socket.emit('team_error', { message: 'Usuario inválido.' });
            const accessError = (0, privateTables_1.tableEntryError)(room.privateAccess, socket, cleanUser, room.roomId, password);
            if (accessError)
                return socket.emit('team_error', { message: accessError });
            try {
                if (!(await (0, userService_1.userExistsFresh)(cleanUser))) {
                    socket.emit('team_session_invalid', { message: 'Tu cuenta ya no existe. Volvé a iniciar sesión.' });
                    return;
                }
            }
            catch {
                return socket.emit('team_error', { message: 'No se pudo validar tu cuenta. Intentá nuevamente.' });
            }
            if (room.players.length >= 4)
                return socket.emit('team_error', { message: 'La mesa ya está completa.' });
            if (getSeatByUser(room, cleanUser))
                return socket.emit('team_error', { message: 'Ese usuario ya está sentado en la mesa.' });
            const elsewhere = Array.from(teamRooms.values()).find(r => r.roomId !== room.roomId && r.phase !== 'MATCH_OVER' && getSeatByUser(r, cleanUser));
            if (elsewhere)
                return socket.emit('team_error', { message: `Ese usuario ya está en ${elsewhere.roomId}.` });
            const activePresence = (0, activeGameRegistry_1.getActiveGamePresence)(cleanUser);
            if (activePresence) {
                return socket.emit('team_error', {
                    message: activePresence.mode === '1v1'
                        ? 'Ya estás en una mesa 1 vs 1. Salí de esa mesa antes de entrar a una 2 vs 2.'
                        : 'Ya estás participando en otra mesa 2 vs 2.'
                });
            }
            const joinKey = `${room.roomId}:${cleanUser.toLowerCase()}`;
            if (pendingTeamJoins.has(joinKey))
                return socket.emit('team_error', { message: 'Ya se está procesando tu ingreso a esta mesa.' });
            pendingTeamJoins.add(joinKey);
            const entryToken = makeEntryToken();
            let claimed = false;
            let debitSucceeded = false;
            let seated = false;
            try {
                if (!(0, activeGameRegistry_1.claimActiveGame)(cleanUser, '2v2', room.roomId)) {
                    return socket.emit('team_error', { message: 'Ya estás participando en otra mesa.' });
                }
                claimed = true;
                const debit = await (0, userService_1.debitTeamRoomEntry)(room.roomId, cleanUser, room.betAmount, entryToken);
                if (!debit.success) {
                    (0, activeGameRegistry_1.releaseActiveGame)(cleanUser, '2v2', room.roomId);
                    claimed = false;
                    return socket.emit('team_error', { message: debit.message || `Necesitás ${room.betAmount} fichas para entrar.` });
                }
                debitSucceeded = true;
                // Revalidamos después del débito por si otro jugador completó o cerró la mesa.
                const liveRoom = teamRooms.get(room.roomId);
                if (liveRoom !== room || room.phase !== 'WAITING' || room.waitingLeaves || room.players.length >= 4 || getSeatByUser(room, cleanUser)) {
                    await (0, userService_1.refundTeamRoomEntry)(room.roomId, cleanUser, room.betAmount, entryToken);
                    (0, activeGameRegistry_1.releaseActiveGame)(cleanUser, '2v2', room.roomId);
                    claimed = false;
                    return socket.emit('team_error', { message: 'La mesa dejó de estar disponible. Se devolvieron tus fichas.' });
                }
                const seatNumber = room.players.length;
                const player = {
                    seat: seatNumber,
                    userId: cleanUser,
                    socketId: socket.id,
                    connected: true,
                    team: (0, teamTrucoGame_1.teamForSeat)(seatNumber),
                    entryToken
                };
                room.players.push(player);
                seated = true;
                roomLog(room, `👤 ${cleanUser} se sentó en J${seatNumber + 1} · Equipo ${player.team}${room.betAmount > 0 ? ` · entrada ${room.betAmount} fichas` : ''}.`);
                socket.join(room.roomId);
                socket.emit('team_room_joined', { roomId: room.roomId, balance: debit.balance });
                if (room.players.length === 4) {
                    room.phase = 'CHOOSING_TEAMMATE';
                    pauseChoice(io, room);
                }
                sendRoomState(io, room);
                broadcastTables(io);
            }
            catch (err) {
                if (debitSucceeded && !seated) {
                    try {
                        await (0, userService_1.refundTeamRoomEntry)(room.roomId, cleanUser, room.betAmount, entryToken);
                    }
                    catch { }
                }
                if (claimed && !seated)
                    (0, activeGameRegistry_1.releaseActiveGame)(cleanUser, '2v2', room.roomId);
                console.error('Error entrando a mesa 2v2:', err);
                socket.emit('team_error', { message: 'No se pudo ingresar a la mesa 2v2.' });
            }
            finally {
                pendingTeamJoins.delete(joinKey);
            }
        });
        socket.on('team_choice_visibility', payload => {
            const room = teamRooms.get(String(payload?.roomId || ''));
            if (!room || room.phase !== 'CHOOSING_TEAMMATE' ||
                getSeatBySocket(room, socket.id)?.userId !== room.creatorId ||
                String(socket.data.tournamentUser || '').toLowerCase() !== room.creatorId.toLowerCase())
                return;
            if (payload.visible === true)
                resumeChoice(io, room);
            else if (payload.visible === false && room.teammateDeadline) {
                pauseChoice(io, room);
                sendRoomState(io, room);
            }
        });
        socket.on('team_choose_teammate', (payload, ack) => {
            const reply = (status, message = '') => {
                if (typeof ack === 'function')
                    ack({ status, message });
                else if (message)
                    socket.emit('team_error', { message });
            };
            const room = teamRooms.get(String(payload?.roomId || ''));
            if (!room || room.phase !== 'CHOOSING_TEAMMATE')
                return reply('closed', 'La elección de compañero ya terminó.');
            if (String(socket.data.tournamentUser || '').toLowerCase() !== room.creatorId.toLowerCase())
                return reply('denied', 'Solo el creador con su sesión activa puede elegir. Revisá tu sesión.');
            const creator = getSeatBySocket(room, socket.id);
            if (!creator || creator.userId !== room.creatorId)
                return reply('resync', 'La conexión cambió. Volvé a sincronizar la mesa.');
            if (room.teammateDeadline ? Date.now() >= room.teammateDeadline : creatorWaitLeft(room) === 0) {
                reply('closed', 'Se terminó el tiempo para elegir. Se mantienen los equipos originales.');
                return beginTeamMatch(io, room);
            }
            const teammate = room.players.find(p => p !== creator && p.userId === payload?.userId);
            if (!teammate)
                return reply('invalid', 'Elegí a otro jugador de esta mesa.');
            beginTeamMatch(io, room, teammate);
            reply('ok');
        });
        socket.on('team_leave_waiting_room', async ({ roomId }) => {
            const room = teamRooms.get(String(roomId || ''));
            if (!room || room.phase !== 'WAITING')
                return;
            const seat = getSeatBySocket(room, socket.id);
            if (!seat)
                return;
            room.waitingLeaves = (room.waitingLeaves || 0) + 1;
            const refund = await (0, userService_1.refundTeamRoomEntry)(room.roomId, seat.userId, room.betAmount, seat.entryToken)
                .finally(() => { room.waitingLeaves = (room.waitingLeaves || 1) - 1; });
            if (!refund.success) {
                return socket.emit('team_error', { message: refund.message || 'No se pudo devolver la entrada. Seguís sentado para proteger tus fichas.' });
            }
            room.players = room.players.filter(p => p.socketId !== socket.id);
            (0, activeGameRegistry_1.releaseActiveGame)(seat.userId, '2v2', room.roomId);
            room.players.forEach((p, index) => {
                p.seat = index;
                p.team = (0, teamTrucoGame_1.teamForSeat)(index);
            });
            socket.leave(room.roomId);
            socket.emit('team_left_waiting_room', { roomId: room.roomId, balance: refund.balance });
            if (!room.players.length)
                teamRooms.delete(room.roomId);
            else {
                room.creatorId = room.players[0].userId;
                roomLog(room, `🚪 ${seat.userId} salió de la mesa${room.betAmount > 0 ? ' y recuperó su entrada' : ''}.`);
                sendRoomState(io, room);
            }
            broadcastTables(io);
        });
        socket.on('team_check_active_room', async ({ userId }) => {
            const cleanUser = String(userId || '').trim();
            if (!cleanUser)
                return;
            try {
                if (!(await (0, userService_1.userExistsFresh)(cleanUser))) {
                    socket.emit('team_session_invalid', { message: 'Tu cuenta ya no existe. Volvé a iniciar sesión.' });
                    return;
                }
            }
            catch {
                return;
            }
            const room = Array.from(teamRooms.values()).find(r => r.phase !== 'MATCH_OVER' && getSeatByUser(r, cleanUser));
            if (room && (0, privateTables_1.privateTableIdentity)(room.privateAccess, socket, cleanUser))
                socket.emit('team_active_room_found', { roomId: room.roomId });
        });
        socket.on('team_reconnect_room', async ({ roomId, userId }) => {
            const room = teamRooms.get(String(roomId || ''));
            if (!room)
                return socket.emit('team_reconnect_failed');
            const reconnectUser = String(userId || '').trim();
            if (!(0, privateTables_1.privateTableIdentity)(room.privateAccess, socket, reconnectUser))
                return socket.emit('team_reconnect_failed');
            try {
                if (!(await (0, userService_1.userExistsFresh)(reconnectUser))) {
                    socket.emit('team_session_invalid', { message: 'Tu cuenta ya no existe. Volvé a iniciar sesión.' });
                    return;
                }
            }
            catch {
                return socket.emit('team_error', { message: 'No se pudo validar tu cuenta. Intentá nuevamente.' });
            }
            const seat = getSeatByUser(room, reconnectUser);
            if (!seat)
                return socket.emit('team_reconnect_failed');
            restoreTeamSeatConnection(io, socket, room, seat);
            socket.emit('team_room_joined', { roomId: room.roomId });
            sendRoomState(io, room);
            if (room.phase === 'MATCH_OVER' && room.betAmount > 0 && !room.settlementComplete) {
                const winnerTeam = room.matchWinnerTeam || (room.scoreA >= room.targetPoints ? 'A' : 'B');
                void settleTeamFinancials(io, room, winnerTeam, 'SCORE_RETRY');
            }
        });
        // Resincronización liviana al volver desde otra pestaña/app sin tocar fichas,
        // turnos ni lógica de juego. También re-vincula el socket si Socket.IO cambió su id.
        socket.on('team_request_room_state', async ({ roomId, userId }) => {
            const room = teamRooms.get(String(roomId || ''));
            if (!room)
                return socket.emit('team_reconnect_failed');
            const stateUser = String(userId || '').trim();
            if (!(0, privateTables_1.privateTableIdentity)(room.privateAccess, socket, stateUser))
                return socket.emit('team_reconnect_failed');
            try {
                if (!(await (0, userService_1.userExistsFresh)(stateUser))) {
                    socket.emit('team_session_invalid', { message: 'Tu cuenta ya no existe. Volvé a iniciar sesión.' });
                    return;
                }
            }
            catch {
                return;
            }
            const seat = getSeatByUser(room, stateUser);
            if (!seat)
                return socket.emit('team_reconnect_failed');
            restoreTeamSeatConnection(io, socket, room, seat);
            sendRoomState(io, room);
        });
        socket.on('team_play_card', ({ roomId, cardId }) => {
            const room = teamRooms.get(String(roomId || ''));
            if (!room || !room.round || room.phase !== 'PLAYING' || room.transitioning)
                return;
            const seat = getSeatBySocket(room, socket.id);
            if (!seat)
                return socket.emit('team_error', { message: 'No pertenecés a esta mesa.' });
            if (room.pendingCall)
                return socket.emit('team_error', { message: 'Primero hay que responder al canto pendiente.' });
            if (!availableActions(room, seat).includes('PLAY_CARD'))
                return socket.emit('team_error', { message: 'No es tu turno.' });
            const result = room.round.playCard(seat.seat, String(cardId || ''));
            if (!result.success)
                return socket.emit('team_error', { message: result.message || 'No se pudo jugar la carta.' });
            roomLog(room, `🃏 ${seat.userId} jugó ${String(cardId).replace('_', ' ')}.`);
            if (result.isTrickOver) {
                const label = result.trickWinnerTeam === 'PARDA'
                    ? 'Parda'
                    : `Equipo ${result.trickWinnerTeam}`;
                roomLog(room, `✋ Baza: ${label}.`);
            }
            if (result.roundOver && result.winnerTeam) {
                return finishMatchOrScheduleNext(io, room, result.winnerTeam, room.trucoStake, 'bazas');
            }
            const nextSeat = room.round.currentTurnSeat;
            const nextPlayer = getSeat(room, nextSeat);
            if (nextPlayer) {
                roomLog(room, result.isTrickOver
                    ? `➡️ Nueva baza. Sale ${nextPlayer.userId}.`
                    : `➡️ Turno de ${nextPlayer.userId}.`);
            }
            sendRoomState(io, room);
        });
        socket.on('team_send_call', ({ roomId, callType }) => {
            const room = teamRooms.get(String(roomId || ''));
            if (!room || room.phase !== 'PLAYING' || room.transitioning)
                return;
            const seat = getSeatBySocket(room, socket.id);
            if (!seat)
                return socket.emit('team_error', { message: 'No pertenecés a esta mesa.' });
            handleCall(io, socket, room, seat, String(callType || ''));
        });
        socket.on('team_restart_match', ({ roomId }) => {
            const room = teamRooms.get(String(roomId || ''));
            if (!room || room.phase !== 'MATCH_OVER')
                return;
            if (room.finishLobbyTimer) {
                clearTimeout(room.finishLobbyTimer);
                room.finishLobbyTimer = undefined;
            }
            const seat = getSeatBySocket(room, socket.id);
            if (!seat || seat.seat !== 0)
                return socket.emit('team_error', { message: 'Solo J1 puede iniciar la revancha.' });
            if (room.betAmount > 0)
                return socket.emit('team_error', { message: 'Para una revancha con fichas deben crear una mesa nueva, así se debitan nuevamente las 4 entradas.' });
            const reclaimed = [];
            for (const player of room.players) {
                if (!(0, activeGameRegistry_1.claimActiveGame)(player.userId, '2v2', room.roomId)) {
                    for (const claimed of reclaimed)
                        (0, activeGameRegistry_1.releaseActiveGame)(claimed.userId, '2v2', room.roomId);
                    return socket.emit('team_error', {
                        message: `${player.userId} ya está participando en otra mesa. No se puede iniciar la revancha.`
                    });
                }
                reclaimed.push(player);
            }
            room.settlementInProgress = false;
            room.settlementComplete = false;
            room.settlementSummary = null;
            room.matchWinnerTeam = null;
            clearTeamTurnTimer(room);
            clearTeamDisconnectTimer(room);
            room.players.forEach(player => { player.connected = !!player.socketId; });
            room.scoreA = 0;
            room.scoreB = 0;
            room.manoSeat = 0;
            room.phase = 'PLAYING';
            roomLog(room, '🔁 Revancha iniciada.');
            startRound(io, room);
            broadcastTables(io);
        });
        socket.on('team_abandon_match', ({ roomId }) => {
            const room = teamRooms.get(String(roomId || ''));
            if (!room || room.phase !== 'PLAYING')
                return;
            const seat = getSeatBySocket(room, socket.id);
            if (!seat)
                return socket.emit('team_error', { message: 'No pertenecés a esta mesa.' });
            finishTeamMatchByForfeit(io, room, seat, 'ABANDON');
        });
        socket.on('team_show_cards_to_teammate', ({ roomId }) => {
            const room = teamRooms.get(String(roomId || ''));
            if (!room || !room.round)
                return socket.emit('team_error', { message: 'No hay una mano activa para mostrar.' });
            const seat = getSeatBySocket(room, socket.id);
            if (!seat)
                return socket.emit('team_error', { message: 'No pertenecés a esta mesa.' });
            const teammate = room.players.find(p => p.team === seat.team && p.seat !== seat.seat);
            if (!teammate?.socketId || !teammate.connected) {
                return socket.emit('team_error', { message: 'Tu compañero no está conectado.' });
            }
            const cards = room.round.getPlayerBySeat(seat.seat)?.cards || [];
            if (!cards.length)
                return socket.emit('team_error', { message: 'Ya no tenés cartas en la mano para mostrar.' });
            io.to(teammate.socketId).emit('team_teammate_cards_reveal', {
                fromSeat: seat.seat,
                fromUserId: seat.userId,
                cards,
                durationMs: 3000
            });
            socket.emit('team_teammate_cards_sent', { toUserId: teammate.userId, durationMs: 3000 });
            sendRoomState(io, room);
        });
        socket.on('team_send_private_chat', (payload) => {
            const { roomId, text } = payload || {};
            const room = teamRooms.get(String(roomId || ''));
            if (!room || room.phase !== 'PLAYING')
                return;
            const seat = getSeatBySocket(room, socket.id);
            if (!seat)
                return socket.emit('team_error', { message: 'No pertenecés a esta mesa.' });
            if (String(socket.data.tournamentUser || '').toLowerCase() !== seat.userId.toLowerCase()) {
                return socket.emit('team_error', { message: 'Volvé a iniciar sesión para usar el chat privado.' });
            }
            const cleanText = String(text || '').replace(/\s+/g, ' ').trim();
            if (!cleanText)
                return;
            if (cleanText.length > 160)
                return socket.emit('team_error', { message: 'El mensaje es demasiado largo.' });
            pushTeamChat(room, seat.team, seat.seat, seat.userId, cleanText);
            sendRoomState(io, room);
        });
        socket.on('disconnect', () => {
            for (const room of teamRooms.values()) {
                const seat = getSeatBySocket(room, socket.id);
                if (!seat)
                    continue;
                // Si el socket ya fue reemplazado por una reconexión más nueva, no marcamos
                // al jugador como desconectado por el cierre del socket viejo.
                if (seat.socketId !== socket.id)
                    continue;
                if (room.phase === 'CHOOSING_TEAMMATE' && seat.userId === room.creatorId)
                    pauseChoice(io, room);
                seat.connected = false;
                seat.socketId = undefined;
                if (room.phase === 'PLAYING') {
                    startTeamDisconnectGrace(io, room, seat);
                }
                else {
                    roomLog(room, `📡 ${seat.userId} se desconectó.`);
                }
                sendRoomState(io, room);
                break;
            }
        });
    });
}
