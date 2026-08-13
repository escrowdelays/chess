# Развёрнутые контракты

**Назначение файла:** какие адреса сейчас живые, чем они связаны между собой и как
проверить, что связь не разъехалась. Адреса меняются при каждом передеплое — правьте
здесь в том же коммите.

Секретов в этом файле нет и быть не должно. Мнемоника деплоера лежит в
`packages/contracts/.env`, мнемоника оракула — в `packages/oracle/.env`; оба файла
закрыты `.gitignore`. Кошельки участников живут только в браузерном кошельке.

---

## TON testnet — 13 августа 2026

| Что | Адрес |
|---|---|
| `TestUsdtMaster` (tUSDT) | `EQAIqgSxeOT6EHq8LJTg5sN9WfjgDlgpgE8EeXrmS8Kqdvbi` |
| `PoolFactory` | `EQBR2KIwewdjeY2TG6958aW_D_iMG4CsXalINeqaimz_rH2M` |
| Админ фабрики и мастера (деплоер) | `EQAM_NbWbz0wt0TgfP6YwRyTIS4aK4Z8G4HPthVxPu4ScVcY` |
| Кошелёк оракула (v4R2) | `EQBRFECyDaoyJnrm0QU_tsVqezD5Adc_T5jv93UTpa-o5qG0` |

| Параметр | Значение |
|---|---|
| Публичный ключ оракула | `a51cbfd53630e25d585f54ca3cba119288ba02f3836ac221c219af3cf664409d` |
| Хэш кода `ChallengePool` | `aa3677c21a1f53f3b1752cdcf599ee2b7d49b3ea7b95b04a1c2f833e42533195` |
| `minQuarantinePeriod` фабрики | 0 секунд (testnet) |
| Кран tUSDT | 10 000 tUSDT за вызов, 0.1 TON, доступен кому угодно |

Все кошельки — **v4R2**. Это не мелочь: оракул создаёт свой кошелёк как
`WalletContractV4`, а браузерные кошельки по умолчанию показывают W5, и адрес того же
ключа в двух версиях разный. Пополненный W5-адрес выглядит как пополненный оракул и не
является им.

---

## Как проверить, что ничего не разъехалось

Фабрика хранит снимок адреса и ключа оракула. Если снимок не совпадает с тем, что
реально работает, пул примет взносы и не примет счёт — и отменится по `oracleDeadline`
через несколько часов, а не через несколько секунд. Проверка стоит двух команд:

```bash
curl -s http://localhost:8787/health
cd packages/contracts && ./node_modules/.bin/blueprint run showFactory --testnet --mnemonic <factory>
```

`oracleAddress` и `oraclePublicKey` из первого должны совпасть с `Oracle address` и
`Oracle public key` из второго. Адрес может быть записан в другой форме (`EQ…` против
`0Q…` — это флаги bounceable и testnet, а не другой аккаунт), поэтому сравнивать надо
либо ключ, либо адреса после `Address.parse`.

Свежесозданный пул проверяется тем же движением, и проверять его стоит **до первого
взноса**: конфиг пишется один раз и не перезаписывается.

```bash
cd packages/contracts && ./node_modules/.bin/blueprint run showPool --testnet --mnemonic <pool>
```

Смотреть в первую очередь на расписание. Форма создания подставляет начало через час,
а конец — через семь дней от момента её открытия, и если начало сдвинуть руками, конец
останется недельным. Пул с таким расписанием ведёт себя безупречно и не засчитывает
ничего: партии до `Starts` не считаются, а счёт оракул считает после `Ends`.

---

## Как развернуть заново

Порядок обязателен: сначала оракул, потому что его адрес и ключ вводятся в фабрику, а
угадать их нельзя.

```bash
# 1. Оракул. Берём oracleAddress и oraclePublicKey из ответа.
npm run start --workspace @chesscrow/oracle
curl -s http://localhost:8787/health

# 2. Жетон.
cd packages/contracts
./node_modules/.bin/blueprint run deployTestUsdt --testnet --mnemonic

# 3. Фабрика. Аргументы позиционные, значения — из шагов 1 и 2.
./node_modules/.bin/blueprint run deployPoolFactory --testnet --mnemonic \
  <jettonMaster> <oracleAddress> <oraclePublicKey>

# 4. Проверка.
./node_modules/.bin/blueprint run showFactory --testnet --mnemonic <factory>
```

Аргументы у скриптов не для красоты: `ui.input` из Blueprint при перенаправленном stdin
печатает вопрос и **завершается с кодом 0**, ничего не развернув. Отвечать на его вопросы
из пайпа нельзя — либо интерактивно, либо аргументами.

Новый адрес фабрики нужно отдать вебу. В сборку он попадает через
`VITE_FACTORY_ADDRESS` в `packages/web/.env.local`, но на демо удобнее панель настроек на
главной странице: она правит адрес в `localStorage` без пересборки.
