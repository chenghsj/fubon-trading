import { useCertificates } from '@/hooks/use-certificates';
import { CERTIFICATE_PAGE, certificateNotice, certificateSummary } from '@/lib/certificates';
import { FieldDescription } from '@/components/ui/field';
import * as styles from './fubon-status.css';

/** 頂端橫幅：30 天內到期或已到期才出現 */
export function FubonCertificateNotice({ instance }: { instance: string | undefined }) {
    const rows = useCertificates(instance);
    return <>{rows?.map(cert => {
        const text = certificateNotice(cert);
        return text && <span key={cert.kind} className={styles.notice}>
            {text}，{cert.kind === 'production'
                ? <>請到<a className={styles.noticeLink} href={CERTIFICATE_PAGE} target="_blank" rel="noreferrer">富邦網頁</a>申請新憑證，再到「富邦連線設定」更新</>
                : <>執行 <code>pnpm sandbox:cert</code> 更新</>}
        </span>;
    })}</>;
}

/** 富邦連線設定裡的到期日 */
export function FubonCertificateDates({ instance }: { instance: string }) {
    const rows = useCertificates(instance);
    return <>{rows?.map(cert => <FieldDescription key={cert.kind}>{certificateSummary(cert)}</FieldDescription>)}</>;
}
