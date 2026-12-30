import { useEffect, useState } from 'react';
import { apiGet } from '@/lib/api';
import type { CertificateInfo, CertificateResponse } from '@/lib/certificates';

const REFRESH_MS = 6 * 60 * 60_000; // 開著過夜也會更新剩餘天數
const RETRY_MS = 5 * 60_000;

/** instance 為空（服務未連線）時不查；null 表示尚未取得 */
export function useCertificates(instance: string | undefined): CertificateInfo[] | null {
    const [rows, setRows] = useState<CertificateInfo[] | null>(null);
    useEffect(() => {
        setRows(null);
        if (!instance) return;
        let disposed = false;
        let timer: ReturnType<typeof setTimeout>;
        const load = async () => {
            let wait = REFRESH_MS;
            try {
                const next = await apiGet<CertificateResponse>('/api/v1/settings/certificates');
                if (!disposed) setRows(next.certificates);
            } catch { wait = RETRY_MS; }
            if (!disposed) timer = setTimeout(load, wait);
        };
        void load();
        return () => { disposed = true; clearTimeout(timer); };
    }, [instance]);
    return rows;
}
