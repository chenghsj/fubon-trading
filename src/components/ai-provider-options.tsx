import { SelectOption, SelectOptionGroup } from '@/components/ui/select-control';
import type { ChartAiConcreteProviderId } from '@/lib/chart-ai';

type ProviderChoice = { id: ChartAiConcreteProviderId; label: string; available: boolean };

const GROUP_OF: Record<ChartAiConcreteProviderId, 'CLI' | 'API'> = {
    agy: 'CLI',
    codex: 'CLI',
    claude: 'CLI',
    gemini_api: 'API',
    openai_api: 'API',
    anthropic_api: 'API',
};

/** Engine choices for a SelectControl, split the same way as 設定 → Agent. */
export function AiProviderOptions({ providers }: { providers: readonly ProviderChoice[] }) {
    return (['CLI', 'API'] as const).map((group) => {
        const items = providers.filter((p) => GROUP_OF[p.id] === group);
        return items.length > 0 && (
            <SelectOptionGroup key={group} label={group}>
                {items.map((p) => (
                    <SelectOption key={p.id} value={p.id}>
                        {p.available ? p.label : `${p.label}（未就緒）`}
                    </SelectOption>
                ))}
            </SelectOptionGroup>
        );
    });
}
