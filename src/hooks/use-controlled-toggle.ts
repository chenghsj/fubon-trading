// 面板顯示開關的受控／非受控共用寫法：有 onChange（主視窗 block）時值跟著
// 版面一起存，prop 是受控值；沒有時（彈出視窗）prop 只當初始值，之後用元件內 state。
import { useState } from 'react';

export function useControlledToggle(
    prop: boolean | undefined,
    onChange: ((next: boolean) => void) | undefined,
    // 沒帶欄位時的值（換版面沒有這個欄位就回到它）
    fallback: boolean,
): [boolean, () => void] {
    const [local, setLocal] = useState(prop ?? fallback);
    const value = onChange ? (fallback ? prop !== false : prop === true) : local;
    const toggle = () => {
        setLocal(!value);
        onChange?.(!value);
    };
    return [value, toggle];
}
