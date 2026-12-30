// 富邦憑證到期日：後端只回傳種類與日期，不含路徑或身分。
export interface CertificateInfo {
    kind: 'production' | 'test';
    readable: boolean;
    expires_at: string | null;
    /** 以台北日期計，到期當天為 0 */
    days_left: number | null;
    expired: boolean | null;
}
export interface CertificateResponse { certificates: CertificateInfo[]; instance_id: string }

export const CERTIFICATE_NOTICE_DAYS = 30;
/** 富邦官方的憑證申請與匯出頁 */
export const CERTIFICATE_PAGE = 'https://www.fbs.com.tw/TradeAPI/docs/key/';

const names = { production: '正式憑證', test: 'Sandbox 測試憑證' } as const;
const day = (iso: string) => new Date(iso).toLocaleDateString('sv-SE', { timeZone: 'Asia/Taipei' });

/** 頂端提醒：到期前 30 天起，過期後持續顯示；讀不到效期不在這裡提醒 */
export function certificateNotice(cert: CertificateInfo): string | null {
    if (!cert.readable || !cert.expires_at || cert.days_left === null) return null;
    if (!cert.expired && cert.days_left > CERTIFICATE_NOTICE_DAYS) return null;
    const when = cert.expired ? `已於 ${day(cert.expires_at)} 到期`
        : cert.days_left === 0 ? '今天到期' : `將於 ${day(cert.expires_at)} 到期（剩 ${cert.days_left} 天）`;
    return `${names[cert.kind]}${when}`;
}

/** 連線設定裡的一行：讀不到要明講，不能看起來像沒問題 */
export function certificateSummary(cert: CertificateInfo): string {
    if (!cert.readable || !cert.expires_at) return `${names[cert.kind]}：無法讀取到期日，請確認憑證檔案`;
    return `${names[cert.kind]}：${day(cert.expires_at)} ${cert.expired ? '已到期' : '到期'}`;
}
