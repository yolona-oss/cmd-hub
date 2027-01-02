import type { CommandCatalogOptions } from '@cmd-hub/core'

export const commandCatalog = {
    mode: 'merge',
    menu: {
        report_preview: { label: 'Разобрать пример' },
        report_compare: { label: 'Проверить выгрузку' },
        report_scenario: { label: 'Оценить снижение возвратов' },
        report_export: { label: 'Скачать отчёт' },
        greet: { label: 'Greeting command' },
        counter: { label: 'Live counter' },
    },
    billing: { prices: { report_export: { credits: 2 } } },
} satisfies CommandCatalogOptions
