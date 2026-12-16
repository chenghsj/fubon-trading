/** Broker accounting can trail its own order/fill report, so one read right
 *  after the report may still see the old position or no executions. */
export function brokerReportFollowUps(raw: string): number[] {
    try {
        const reason = (JSON.parse(raw) as { reason?: unknown }).reason;
        return reason === 'broker_fill' || reason === 'broker_order' ? [2500, 8000] : [];
    } catch { return []; }
}

/** Coalesce reports, but retain an event received during an in-flight read. */
export function createFubonReconciler(refresh: () => Promise<void>, delay = 300) {
    let dirty = false;
    let running = false;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let followUps: ReturnType<typeof setTimeout>[] = [];
    function schedule() {
        dirty = true;
        if (!running && timer === undefined) timer = setTimeout(() => { void run(); }, delay);
    }
    async function run() {
        timer = undefined;
        running = true;
        do {
            dirty = false;
            try { await refresh(); }
            catch { /* shared trading state retains the concrete query error */ }
        } while (dirty && !stopped);
        running = false;
    }
    return {
        /** `after`: extra reads this many ms from now; a newer report restarts them. */
        request(after: number[] = []) {
            if (stopped) return;
            schedule();
            if (!after.length) return;
            followUps.forEach(clearTimeout);
            followUps = after.map(ms => setTimeout(() => {
                dirty = true;
                if (!running && timer === undefined) void run();
            }, ms));
        },
        stop() { stopped = true; clearTimeout(timer); followUps.forEach(clearTimeout); },
    };
}

export function isBrokerFill(raw: string): boolean {
    try { return (JSON.parse(raw) as { reason?: unknown }).reason === 'broker_fill'; } catch { return false; }
}

/** Keep asking again while the last read failed, backing off to the last delay. */
export function createQueryRetry(failed: () => boolean | 'loading', retry: () => void, delays = [2000, 5000, 10_000, 20_000, 30_000]) {
    let attempt = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    function check() {
        if (stopped) return;
        const now = failed();
        // A read in progress has no outcome yet: it must not reset the backoff.
        if (now === 'loading') return;
        if (!now) { clearTimeout(timer); timer = undefined; attempt = 0; return; }
        if (timer !== undefined) return;
        timer = setTimeout(() => {
            timer = undefined;
            if (stopped || failed() !== true) return;
            attempt++;
            retry();
        }, delays[Math.min(attempt, delays.length - 1)]);
    }
    return { check, stop() { stopped = true; clearTimeout(timer); } };
}
