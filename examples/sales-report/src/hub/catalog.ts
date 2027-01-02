import type { HubProfile } from './app'

export const applicationProfile = {
    billing: true,
    federation: { applicationsOpen: true, managedSessions: { report_export: [], counter: ['state.count'] } },
    commandCatalog: {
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
    },
} satisfies HubProfile

export const draftFields = {
    counter: ['args/steps'],
    greet: ['style'],
    report_export: ['args/order', 'args/breakdown'],
    report_compare: ['breakdown', 'reduction'],
    report_scenario: ['reduction'],
}
