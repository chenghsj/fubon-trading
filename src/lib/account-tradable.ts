import { knownServerInfo } from './server-info-store';
import { brokerCapabilities } from './broker-capabilities';
import type { Account } from './types/portfolio';

/** Paper trading permits unsigned accounts; production and unknown modes
 * require the original signed flag. Never rewrite the wire account. */
export function canTrade(account: Account | null | undefined): boolean {
    const caps = brokerCapabilities(knownServerInfo());
    if (!caps.tradingConnected) return false;
    return !!account && (caps.unsignedAccountsTradable || account.signed === true);
}
