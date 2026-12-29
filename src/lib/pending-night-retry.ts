/** 富邦傍晚才把前一晚夜盤發布到歷史資料。後端回報 `pending_night` 時，隔一段時間重抓，補齊就停。 */
export const PENDING_NIGHT_RETRY_MS = 5 * 60_000;
// 4 小時：15:00 開盤到實際看過的最晚發布時間（19 點前後）還有餘裕
export const PENDING_NIGHT_MAX_RETRIES = 48;

export function createPendingNightRetry(reload: () => void) {
    let source = '';
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tries = new Map<string, number>();
    const stop = () => {
        clearTimeout(timer);
        timer = undefined;
    };
    return {
        /** 圖表換了商品、時段或日期：先前排的重抓不再適用。 */
        follow(next: string) {
            if (next === source) return;
            stop();
            source = next;
        },
        /** 某次歷史回應到了。同一來源只排一個重抓，換週期不重複排。 */
        report(from: string, pending: boolean | undefined) {
            if (!pending || from !== source || timer !== undefined) return;
            const used = tries.get(from) ?? 0;
            if (used >= PENDING_NIGHT_MAX_RETRIES) return;
            timer = setTimeout(() => {
                timer = undefined;
                tries.set(from, used + 1);
                reload();
            }, PENDING_NIGHT_RETRY_MS);
        },
        stop,
    };
}
