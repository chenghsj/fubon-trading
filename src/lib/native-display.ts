import { maskAccountId, maskMoney } from './privacy';
const moneyKey=/(amount|money|value|fee|tax|qty|quantity|volume|price|quota|ratio|cost|margin|loan|collateral|profit|loss|interest|percentage|buy_settlement|sell_settlement|lots?|equity|pnl|balance)/i;
const sideKey=/(^|\.)(buy_sell|buy_sell_leg2|direction|side|condition_buy_sell)$/i;
const pnlToneKey=/(pnl|profit_or_loss|realized_profit|realized_loss|unrealized_profit|unrealized_loss|total_bs_value|change)/i;
const signedPnlKey=/(pnl|profit_or_loss|change|total_bs_value)/i;
const positiveSides=new Set(['buy','買','買進','做多','多','long']);
const negativeSides=new Set(['sell','賣','賣出','做空','空','short']);

export type NativeTone = 'up' | 'down' | 'neutral';

export function isSignedPnlKey(key:string):boolean {
    return signedPnlKey.test(key);
}

export function isSensitiveMoneyKey(key:string):boolean {
    return moneyKey.test(key);
}

export function nativeValueTone(value:unknown,key:string,maskedMoney=false):NativeTone {
    if(value===null||value===undefined)return 'neutral';
    if(sideKey.test(key)){
        const normalized=String(value).trim().toLowerCase();
        if(positiveSides.has(normalized))return 'up';
        if(negativeSides.has(normalized))return 'down';
        return 'neutral';
    }
    if(pnlToneKey.test(key)){
        if(maskedMoney)return 'neutral';
        const num=typeof value==='number'?value:typeof value==='string'&&value.trim()!==''?Number(value.replace(/,/g,'')):NaN;
        if(!Number.isFinite(num)||num===0)return 'neutral';
        if(/(realized_loss|unrealized_loss)$/i.test(key))return 'down';
        return num>0?'up':'down';
    }
    return 'neutral';
}

export function nativeDisplay(value:unknown,key:string,priv:boolean,money:boolean,accountScoped:boolean):unknown {
    if(Array.isArray(value))return value.map(item=>nativeDisplay(item,key,priv,money,accountScoped));
    if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).map(([name,item])=>[name,nativeDisplay(item,name,priv,money,accountScoped)]));
    if(value===null||value===undefined)return value;
    if(priv&&/(^|\.)(account|account_id|branch_no|broker_id|person_id|personal_id)$/.test(key))return maskAccountId(String(value),true);
    if(accountScoped&&(priv||money)&&typeof value==='string'&&/(content|message|advisory|error|memo|remark|description|detail|info|msg)/i.test(key))return '內容已依隱私設定隱藏';
    if(money&&accountScoped&&moneyKey.test(key))return maskMoney(String(value),true);
    return value;
}
