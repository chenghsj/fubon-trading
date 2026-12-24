import { accountMatches } from './flash-account';
import { getCachedContract } from './contracts-cache';
import type { Account, AccountedPosition, AccountFunds, EquityBasisRow } from './types/portfolio';

const holdingKey = (p: { code: string; direction: string; price: number }) => `${p.code}|${p.direction}|${p.price}`;

/** Open holdings behind a futures account's equity reading, one row per code/side/cost. */
export function equityBasis(positions: AccountedPosition[], account: Account): EquityBasisRow[] {
    const rows = new Map<string, EquityBasisRow>();
    for (const p of positions) {
        if (!accountMatches(p.account, account)) continue;
        const row = rows.get(holdingKey(p));
        if (row) { row.quantity += p.quantity; row.pnl += p.pnl; }
        else rows.set(holdingKey(p), { code: p.code, direction: p.direction, price: p.price, quantity: p.quantity, pnl: p.pnl });
    }
    return [...rows.values()];
}

/** 權益數 moves with TWD futures only: option premium is not part of it, and
 * other currencies have their own equity row. */
const movesEquity = (code: string) => {
    const contract = getCachedContract(code);
    // The broker writes the same currency as TWD or NTD depending on the API.
    return contract?.security_type === 'FUT' && ['TWD', 'NTD'].includes(contract.currency ?? 'TWD');
};

/** Open P&L change since the broker's equity was read; null when the holdings
 * are no longer the ones that equity covers (a fill needs a new reading). */
function pnlSinceReading(basis: EquityBasisRow[], now: EquityBasisRow[]): number | null {
    if (basis.length !== now.length) return null;
    let change = 0;
    for (const row of now) {
        const old = basis.find(b => holdingKey(b) === holdingKey(row));
        if (!old || old.quantity !== row.quantity) return null;
        if (movesEquity(row.code)) change += row.pnl - old.pnl;
    }
    return change;
}

/**
 * Display only, never for trading checks: futures equity between two account
 * readings, following the same marks as the open P&L.
 * - Local paper: Broker.margin() defines equity as settled cash plus open P&L.
 * - Broker accounts: the broker's own equity plus the open P&L change since it
 *   was read. Available margin and the risk figures stay as the broker gave them.
 * While a refresh runs (`loading`) positions can be newer than the cash of a
 * paper row, so it waits; a broker row is protected by its holdings check.
 */
export function displayFunds(row: AccountFunds, positions: AccountedPosition[], loading = false): AccountFunds {
    const { account, margin } = row;
    if (!margin || row.error || account.account_type !== 'F') return row;
    const held = positions.filter(p => accountMatches(p.account, account));
    if (!held.some(p => p.markedAt && p.markedAt >= (row.updatedAt ?? 0))) return row;
    if (account.broker_id === 'LOCAL') {
        if (loading || !['PAPER-F', 'PAPER-AUTO-F'].includes(account.account_id)) return row;
        const pnl = held.reduce((sum, p) => sum + p.pnl, 0);
        const equity = margin.today_balance + pnl;
        if (!Number.isFinite(equity)) return row;
        return { ...row, margin: { ...margin, future_open_position: pnl,
            equity, equity_amount: equity, available_margin: equity } };
    }
    const change = row.equityBasis ? pnlSinceReading(row.equityBasis, equityBasis(positions, account)) : null;
    // Nothing that moves equity is held, or a simulated account the broker
    // answers with zeros: keep the broker's own figure.
    if (change === null || !margin.equity || !held.some(p => movesEquity(p.code))) return row;
    const equity = margin.equity + change;
    if (!Number.isFinite(equity)) return row;
    return { ...row, margin: { ...margin, equity, equity_amount: margin.equity_amount + change } };
}
