// src/lib/chart-vol-profile-prefs.ts — 分價量疊圖的列數疏密（全域單一選項，跨視窗即時同步）
//
// 顯示與否跟著各面板版面存（Block.chartVolProfile）；疏密是看圖習慣，所有圖表共用。

import { useSyncExternalStore } from 'react';
import type { VolProfileDensity } from './chart-vol-profile';

export const CHART_VOL_PROFILE_DENSITY_KEY = 'sj-pro-chart-vol-profile-density';
const DENSITIES: VolProfileDensity[] = ['coarse', 'normal', 'fine'];
const DEFAULT_DENSITY: VolProfileDensity = 'normal';

function readStored(): VolProfileDensity {
    try {
        const v = localStorage.getItem(CHART_VOL_PROFILE_DENSITY_KEY);
        return DENSITIES.includes(v as VolProfileDensity) ? (v as VolProfileDensity) : DEFAULT_DENSITY;
    } catch {
        return DEFAULT_DENSITY;
    }
}

let current: VolProfileDensity = readStored();
const listeners = new Set<() => void>();

function emit() {
    listeners.forEach((l) => l());
}

try {
    window.addEventListener('storage', (e) => {
        if (e.key !== CHART_VOL_PROFILE_DENSITY_KEY && e.key !== null) return;
        const next = readStored();
        if (next !== current) {
            current = next;
            emit();
        }
    });
} catch {
    // non-browser environment
}

export function getVolProfileDensity(): VolProfileDensity {
    return current;
}

export function setVolProfileDensity(v: VolProfileDensity): void {
    current = v;
    try {
        localStorage.setItem(CHART_VOL_PROFILE_DENSITY_KEY, v);
    } catch {
        // session only
    }
    emit();
}

function subscribe(l: () => void): () => void {
    listeners.add(l);
    return () => {
        listeners.delete(l);
    };
}

export function useVolProfileDensity(): VolProfileDensity {
    return useSyncExternalStore(subscribe, getVolProfileDensity, getVolProfileDensity);
}
