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
