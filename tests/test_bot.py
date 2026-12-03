import time

from conftest import HK

from cdt_monitor import bot, state, timers

ADMIN = 42
CHAT = -100123


def text_update(text, user=ADMIN):
    return {'update_id': 1, 'message': {'date': int(time.time()), 'text': text,
                                        'from': {'id': user}, 'chat': {'id': CHAT}}}


def button(data, user=ADMIN):
    return {'update_id': 2, 'callback_query': {'id': 'cb', 'data': data, 'from': {'id': user},
                                               'message': {'chat': {'id': CHAT}}}}


def test_non_admin_is_ignored(store, sent):
    controller = bot.Controller(store)
    controller.handle(text_update('/pause 香港', user=7))
    assert sent == []


def test_pause_requires_confirmation(store, sent, cloud):
    controller = bot.Controller(store)
    controller.handle(text_update('/pause 香港'))
    assert state.is_paused(HK) is False
    assert '确认对 香港 执行' in sent[-1]
    nonce = next(iter(controller.pending))

    controller.handle(button('confirm|' + nonce, user=99))  # other user: ignored
    assert state.is_paused(HK) is False

    controller.handle(button('confirm|' + nonce))
    assert state.is_paused(HK) is True
    assert controller.pending == {}


def test_expired_confirmation_is_rejected(store, sent, cloud):
    controller = bot.Controller(store)
    controller.handle(text_update('/stop 香港'))
    nonce = next(iter(controller.pending))
    controller.pending[nonce]['expires'] = time.time() - 1
    controller.handle(button('confirm|' + nonce))
    assert cloud.power_calls == []
    assert '已过期' in sent[-1]


def test_timer_add_and_delete_flow(store, sent, cloud):
    controller = bot.Controller(store)
    controller.handle(text_update('/timer_add 香港 stop 23:00'))
    controller.handle(button('confirm|' + next(iter(controller.pending))))
    items = timers.load_timers()
    assert [(t['iid'], t['action'], t['at']) for t in items] == [(HK, 'stop', '23:00')]

    controller.handle(text_update('/timer_del ' + items[0]['id']))
    controller.handle(button('confirm|' + next(iter(controller.pending))))
    assert timers.load_timers() == []


def test_errors_are_reported_to_chat(store, sent):
    controller = bot.Controller(store)
    controller.handle(text_update('/timer_add 香港 stop 25:00'))
    assert sent[-1].startswith('操作未完成：时间格式应为 HH:MM')


def test_list_shows_pause_tag(store, sent):
    state.set_paused(HK, True, 'test')
    bot.Controller(store).handle(text_update('/list'))
    assert '香港 (cn-hongkong) i-hk001 [暂停]' in sent[-1]
