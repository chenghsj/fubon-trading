// Series primitive drawing price zones (FVG / order blocks): each zone is a
// rectangle from the bar that formed it to the right edge of the pane.

import type {
    IChartApi,
    IPrimitivePaneRenderer,
    IPrimitivePaneView,
    ISeriesApi,
    ISeriesPrimitive,
    SeriesAttachedParameter,
    SeriesType,
    Time,
    UTCTimestamp,
} from 'lightweight-charts';
import type { ChartZone } from './chart-structures';
import { bandColors } from './price-band';

export interface ZoneLayerItem {
    zone: ChartZone;
    label: string;
    color: string;
    opacity: number;
    width: number;
    dashed: boolean;
}

type DrawTarget = Parameters<IPrimitivePaneRenderer['draw']>[0];

export class ZoneLayer implements ISeriesPrimitive<Time> {
    private series: ISeriesApi<SeriesType> | null = null;
    private chart: IChartApi | null = null;
    private readonly views: readonly IPrimitivePaneView[] = [{
        zOrder: () => 'bottom',
        renderer: () => ({ draw: target => this.draw(target) }),
    }];

    constructor(private readonly items: readonly ZoneLayerItem[]) {}

    attached(param: SeriesAttachedParameter<Time>): void {
        this.series = param.series;
        this.chart = param.chart;
    }

    detached(): void {
        this.series = null;
        this.chart = null;
    }

    paneViews(): readonly IPrimitivePaneView[] {
        return this.views;
    }

    private draw(target: DrawTarget): void {
        const { series, chart } = this;
        if (!series || !chart) return;
        target.useBitmapCoordinateSpace(({ context: ctx, bitmapSize, horizontalPixelRatio: hr, verticalPixelRatio: vr }) => {
            ctx.save();
            for (const item of this.items) {
                const x = chart.timeScale().timeToCoordinate(item.zone.time as UTCTimestamp);
                const yTop = series.priceToCoordinate(item.zone.top);
                const yBottom = series.priceToCoordinate(item.zone.bottom);
                if (x === null || yTop === null || yBottom === null) continue;
                const left = Math.max(0, Math.round(x * hr));
                const right = bitmapSize.width;
                if (left >= right) continue;
                const top = Math.round(yTop * vr);
                const height = Math.max(1, Math.round(yBottom * vr) - top);
                const { fillColor, borderColor } = bandColors(item.color, item.opacity);
                ctx.fillStyle = fillColor;
                ctx.fillRect(left, top, right - left, height);
                ctx.strokeStyle = borderColor;
                ctx.lineWidth = Math.max(1, Math.round(item.width * hr));
                ctx.setLineDash(item.dashed ? [4 * hr, 4 * hr] : []);
                ctx.beginPath();
                for (const y of [top + 0.5, top + height - 0.5]) {
                    ctx.moveTo(left, y);
                    ctx.lineTo(right, y);
                }
                ctx.stroke();
                ctx.fillStyle = borderColor;
                ctx.font = `${Math.round(10 * vr)}px sans-serif`;
                ctx.textAlign = 'right';
                ctx.textBaseline = 'bottom';
                ctx.fillText(item.label, right - 4 * hr, top - 1 * vr);
            }
            ctx.restore();
        });
    }
}
