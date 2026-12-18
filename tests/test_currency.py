"""Автотесты конвертера: Playwright + подмена ответов API.

Запуск из корня проекта:
    pip install playwright && playwright install chromium
    python tests/test_currency.py
"""
import os, re, sys, threading, functools, http.server, socketserver
from playwright.sync_api import sync_playwright

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, 'tests', 'screenshots')
os.makedirs(OUT, exist_ok=True)
PORT = 8770

class Q(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a): pass
socketserver.TCPServer.allow_reuse_address = True
srv = socketserver.TCPServer(('127.0.0.1', PORT), functools.partial(Q, directory=ROOT))
threading.Thread(target=srv.serve_forever, daemon=True).start()
URL = f'http://127.0.0.1:{PORT}/index.html'

RATES = {'result': 'success', 'base_code': 'USD', 'time_last_update_unix': 1766016000,
         'rates': {'USD': 1, 'EUR': 0.95, 'KGS': 87.5, 'RUB': 100, 'KZT': 500, 'CNY': 7.2, 'GBP': 0.8, 'JPY': 150}}

results = []
def check(name, cond):
    results.append((name, bool(cond)))
    print(('PASS ' if cond else 'FAIL ') + name)

def make_page(browser, mode, ctx=None, **kw):
    ctx = ctx or browser.new_context(**kw)
    page = ctx.new_page()
    errors, calls = [], []
    page.on('console', lambda m: errors.append(m.text) if m.type == 'error' else None)
    page.on('pageerror', lambda e: errors.append(str(e)))

    def api(route):
        calls.append(1)
        m = mode['api']
        if m == 'hang': return
        if m == '429': return route.fulfill(status=429, body='')
        if m == '500': return route.fulfill(status=500, body='oops')
        if m == 'empty': return route.fulfill(json={'result': 'success', 'rates': {}})
        route.fulfill(json=RATES)
    page.route(re.compile(r'open\.er-api\.com'), api)
    return ctx, page, errors, calls

def js_errors(errors):
    return [e for e in errors if not e.startswith('Failed to load resource')]

def text(page, sel): return page.text_content(sel).replace('\xa0', ' ').replace('\u202f', ' ')

with sync_playwright() as p:
    b = p.chromium.launch()

    # 1. Основной сценарий
    mode = {'api': 'ok'}
    ctx, page, errors, calls = make_page(b, mode, viewport={'width': 1280, 'height': 900},
                                         permissions=['clipboard-read', 'clipboard-write'])
    page.goto(URL)
    page.wait_for_selector('#result:not([hidden])')
    check('стартовый пример 100 USD → KGS', text(page, '#result-value') == '8 750 KGS')
    check('курс показан', text(page, '#result-rate') == '1 USD = 87,5 KGS')
    check('статус API connected', 'API connected' in page.text_content('#api-status'))
    check('в списке есть названия валют', 'доллар' in page.text_content('#from-select').lower())
    check('favicon есть', page.get_attribute('link[rel=icon]', 'href').startswith('data:image/svg+xml'))
    page.screenshot(path=os.path.join(OUT, 'cur_desktop0.png'))

    page.fill('#amount-input', '1 000,5')
    check('живой пересчёт с пробелом и запятой', text(page, '#result-value') == '87 543,75 KGS')
    page.click('#convert-button')
    check('история пополнилась', page.locator('.history__item').count() == 1)
    page.click('#swap-button')
    check('обмен валют местами', page.input_value('#from-select') == 'KGS' and 'USD' in text(page, '#result-value'))
    page.select_option('#to-select', 'EUR'); page.select_option('#from-select', 'USD')
    page.click('#convert-button')
    check('кросс-курс USD → EUR', text(page, '#result-value') == '950,47 EUR')
    page.click('#favorite-button')
    check('избранная пара', 'USD → EUR' in page.text_content('#favorites') and page.text_content('#favorite-button') == '★')
    page.click('#copy-button')
    clip = page.evaluate('navigator.clipboard.readText()').replace('\xa0', ' ').replace('\u202f', ' ')
    check('копирование', clip.startswith('1 000,5 USD = 950,47 EUR'))

    page.fill('#amount-input', 'abc')
    check('валидация неверной суммы', 'больше нуля' in page.text_content('#message'))
    page.fill('#amount-input', '0')
    check('валидация нуля', not page.is_hidden('#message'))
    page.fill('#amount-input', '10')
    check('сообщение пропадает после исправления', page.is_hidden('#message'))
    page.click('#convert-button')

    # Кэш: после перезагрузки запрос не повторяется
    n = len(calls)
    page.reload(); page.wait_for_selector('#result:not([hidden])')
    check('после перезагрузки курсы из кэша (без запроса)', len(calls) == n)
    check('после перезагрузки пара сохранилась', page.input_value('#from-select') == 'USD' and page.input_value('#to-select') == 'EUR')
    check('история и избранное сохранились', page.locator('.history__item').count() == 3 and 'USD → EUR' in page.text_content('#favorites'))
    page.locator('#favorites .chip').first.click()
    page.screenshot(path=os.path.join(OUT, 'cur_desktop.png'))

    page.click('#refresh-button'); page.wait_for_timeout(200)
    check('«Обновить курсы» делает запрос', len(calls) == n + 1)

    # Ошибки при наличии кэша
    mode['api'] = '429'; page.click('#refresh-button')
    page.wait_for_function("document.querySelector('#message').textContent.includes('Слишком много')")
    check('429 + показаны сохранённые курсы', 'сохранённые курсы' in page.text_content('#message'))
    check('429: API unavailable', 'API unavailable' in page.text_content('#api-status'))
    check('при ошибке расчёт по кэшу работает', not page.is_hidden('#result'))
    mode['api'] = '500'; page.click('#refresh-button')
    page.wait_for_function("document.querySelector('#message').textContent.includes('код 500')")
    check('500: ошибка сервера', True)

    mode['api'] = 'ok'
    ctx.set_offline(True); page.wait_for_timeout(300)
    check('офлайн: сообщение', 'Нет подключения' in page.text_content('#message'))
    page.click('#refresh-button'); page.wait_for_timeout(300)
    check('офлайн + обновить: нет интернета', 'Нет подключения' in page.text_content('#message'))
    ctx.set_offline(False)
    page.wait_for_function("document.querySelector('#api-status').textContent.includes('API connected')")
    check('сеть вернулась → API connected', page.is_hidden('#message'))

    page.click('.history__clear')
    check('история очищается', page.is_hidden('#history'))
    check('нет JS-ошибок (сценарий 1)', not js_errors(errors))
    if js_errors(errors): print(js_errors(errors))
    ctx.close()

    # 2. Пустой ответ без кэша
    mode = {'api': 'empty'}
    ctx, page, errors, calls = make_page(b, mode)
    page.goto(URL)
    page.wait_for_selector('#message:not([hidden])')
    check('пустой результат', 'пустой список' in page.text_content('#message'))
    check('кнопка конвертации заблокирована без курсов', page.is_disabled('#convert-button'))
    check('нет JS-ошибок (пусто)', not js_errors(errors))
    ctx.close()

    # 3. Таймаут без кэша
    mode = {'api': 'hang'}
    ctx, page, errors, calls = make_page(b, mode)
    page.goto(URL)
    check('лоадер виден', page.is_visible('#loader'))
    check('статус Checking API', 'Checking' in page.text_content('#api-status'))
    page.wait_for_function("document.querySelector('#message').textContent.includes('10 секунд')", timeout=13000)
    check('таймаут 10 с', 'API unavailable' in page.text_content('#api-status') and not page.is_visible('#loader'))
    check('нет JS-ошибок (таймаут)', not js_errors(errors))
    ctx.close()

    # 4. localStorage запрещён + телефон
    mode = {'api': 'ok'}
    ctx, page, errors, calls = make_page(b, mode, viewport={'width': 360, 'height': 760}, is_mobile=True, has_touch=True)
    page.add_init_script("Object.defineProperty(window, 'localStorage', { get() { throw new Error('denied'); } });")
    page.goto(URL); page.wait_for_selector('#result:not([hidden])')
    page.click('#convert-button'); page.click('#favorite-button')
    page.select_option('#to-select', 'RUB'); page.click('#convert-button')
    check('без localStorage всё работает', text(page, '#result-value') == '10 000 RUB' and page.locator('.history__item').count() == 2)
    check('нет горизонтальной прокрутки на телефоне', not page.evaluate('document.documentElement.scrollWidth > window.innerWidth'))
    page.screenshot(path=os.path.join(OUT, 'cur_mobile.png'), full_page=True)
    check('нет JS-ошибок (без хранилища)', not js_errors(errors))
    ctx.close()

    # 5. Тёмная тема
    ctx, page, errors, calls = make_page(b, mode, viewport={'width': 900, 'height': 900}, color_scheme='dark')
    page.goto(URL); page.wait_for_selector('#result:not([hidden])')
    page.screenshot(path=os.path.join(OUT, 'cur_dark.png'))
    ctx.close()
    b.close()

srv.shutdown()
failed = [n for n, ok in results if not ok]
print(f'\n{len(results) - len(failed)}/{len(results)} passed')
sys.exit(1 if failed else 0)
