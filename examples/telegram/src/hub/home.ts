import type { TelegramFlowConfig } from '@cmd-hub/ui-telegram'

export const reportHome: TelegramFlowConfig = {
    home: 'home',
    includeActivityScreens: true,
    screens: {
        home: {
            text: 'Разбор продаж\n\nСравните два месяца, найдите источник потерь и выгрузите расчёт для команды.',
            rows: [
                [{ kind: 'screen', label: 'Разобрать магазин «Север»', to: 'sample' }],
                [{ kind: 'form', label: 'Проверить свою выгрузку', command: 'report_compare' }],
                [{ kind: 'form', label: 'Скачать отчёт', command: 'report_export' }],
                [{ kind: 'screen', label: 'История', to: 'history' }, { kind: 'screen', label: 'Пресеты', to: 'presets' }],
                [{ kind: 'screen', label: 'Примеры команд', to: 'examples' }],
                [{ kind: 'screen', label: 'Формат CSV и кредиты', to: 'help' }],
            ],
        },
        sample: {
            text: 'Магазин «Север»\n\nВ июне заказов больше, а после возвратов осталось меньше денег. Откройте расчёт, чтобы узнать, какой канал повлиял на результат.',
            rows: [
                [{ kind: 'run', label: 'Сравнить май и июнь', command: 'report_preview' }],
                [{ kind: 'screen', label: 'Что, если снизить возвраты?', to: 'scenario' }],
                [{ kind: 'form', label: 'Скачать расчёт', command: 'report_export' }],
                [{ kind: 'back', label: 'Назад' }],
            ],
        },
        scenario: {
            text: 'Что изменится, если сократить возвраты сверх прежней доли? Выберите долю сокращения, чтобы увидеть расчёт.',
            rows: [
                [25, 50, 75].map(reduction => ({
                    kind: 'run' as const, label: `${reduction}%`, command: 'report_scenario',
                    args: { reduction: { value: String(reduction) } },
                })),
                [{ kind: 'screen', label: 'Выбрать другой процент', to: 'scenario', replace: true }],
                [{ kind: 'back', label: 'К сравнению' }],
            ],
        },
        examples: {
            text: 'Примеры cmd-hub. Приветствие проверяет простую команду с параметрами. Счётчик показывает прогресс и сохраняет значение между запусками.',
            rows: [
                [{ kind: 'form', label: 'Приветствие', command: 'greet' }],
                [{ kind: 'form', label: 'Счётчик', command: 'counter' }],
                [{ kind: 'back', label: 'Назад' }],
            ],
        },
        help: {
            text: [
                'Заголовок CSV',
                'period,channel,category,orders,revenue,refunds',
                '',
                'Пример строки',
                '2026-06,Свой сайт,Обувь,42,155000,5000',
                '',
                'Выручка и возвраты должны быть в одних единицах. Бот сравнит два последних месяца.',
                'Разбор бесплатный. Экспорт учитывает тариф хаба. Баланс и пополнение доступны по /credits.',
            ].join('\n'),
            rows: [[{ kind: 'back', label: 'Назад' }]],
        },
    },
}
