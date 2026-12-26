import {findFreeSlots} from './slots.mjs';

(() => {
  const r = (start, end) => ({ start, end });
  const s = (start, end, durationMinutes) =>
    ({ start, end, durationMinutes });
  const w = r("09:00", "18:00");
  const min = minDurationMinutes => ({ minDurationMinutes });

  let passed = 0, failed = 0;

  function test(name, fn) {
    try {
      fn();
      passed++;
      console.log("PASS", name);
    } catch (e) {
      failed++;
      console.error("FAIL", name, e.message);
    }
  }

  function check(name, work, busy, options, expected) {
    test(name, () => {
      const args = [work, busy, options];
      const before = JSON.stringify(args);
      for (let i = 0; i < 2; i++) {
        const actual = findFreeSlots(...args);
        if (JSON.stringify(args) !== before)
          throw Error("入参被修改");
        if (!Array.isArray(actual) ||
            actual.length !== expected.length ||
            expected.some((x, j) => {
              const y = actual[j];
              return !y || Object.keys(y).length !== 3 ||
                x.start !== y.start ||
                x.end !== y.end ||
                x.durationMinutes !== y.durationMinutes;
            }))
          throw Error("实际输出 " + JSON.stringify(actual) +
                      "，期望 " + JSON.stringify(expected));
      }
    });
  }

  function rejects(name, type, ...args) {
    test(name, () => {
      try {
        findFreeSlots(...args);
      } catch (e) {
        if (e instanceof type) return;
        throw Error("异常类型错误 " + e);
      }
      throw Error("未抛出 " + type.name);
    });
  }

  check("空忙碌", w, [], undefined,
    [s("09:00", "18:00", 540)]);

  check("普通分段", w, [r("10:00", "11:00")], {},
    [s("09:00", "10:00", 60),
     s("11:00", "18:00", 420)]);

  check("乱序重叠嵌套重复相邻", w, [
    r("12:00", "13:00"), r("10:30", "12:00"),
    r("10:00", "11:00"), r("10:15", "10:45"),
    r("10:00", "11:00")
  ], min(0), [
    s("09:00", "10:00", 60),
    s("13:00", "18:00", 300)
  ]);

  check("两端裁剪", w, [
    r("08:00", "09:30"), r("17:30", "20:00")
  ], {}, [s("09:30", "17:30", 480)]);

  check("外部及贴边", w, [
    r("01:00", "02:00"), r("08:00", "09:00"),
    r("18:00", "19:00"), r("20:00", "21:00")
  ], {}, [s("09:00", "18:00", 540)]);

  check("完全覆盖", w, [r("00:00", "24:00")], min(0), []);

  check("默认阈值29与30分钟", r("09:00", "10:30"),
    [r("09:29", "10:00")], undefined,
    [s("10:00", "10:30", 30)]);

  check("自定义阈值", w, [r("10:00", "17:01")], min(60),
    [s("09:00", "10:00", 60)]);

  check("零阈值保留一分钟", r("09:00", "09:01"),
    [], min(0), [s("09:00", "09:01", 1)]);

  check("阈值超过工作时长", w, [], min(541), []);

  check("全天", r("00:00", "24:00"), [], {},
    [s("00:00", "24:00", 1440)]);

  check("午夜结束", r("23:00", "24:00"),
    [r("23:00", "23:30")], {},
    [s("23:30", "24:00", 30)]);

  rejects("工作时段为空", TypeError, null, []);
  rejects("忙碌非数组", TypeError, w, {});
  rejects("缺失结束字段", TypeError, w, [{ start: "10:00" }]);
  rejects("时间非字符串", TypeError, r(900, "18:00"), []);
  rejects("格式不严格", TypeError, r("9:00", "18:00"), []);
  rejects("小时越界", RangeError, r("09:00", "25:00"), []);
  rejects("分钟越界", RangeError, r("09:60", "18:00"), []);
  rejects("非法24点", RangeError, r("09:00", "24:01"), []);
  rejects("跨夜工作", RangeError, r("22:00", "06:00"), []);
  rejects("零长度工作", RangeError, r("09:00", "09:00"), []);
  rejects("逆序忙碌", RangeError, w, [r("12:00", "11:00")]);
  rejects("零长度忙碌", RangeError, w, [r("11:00", "11:00")]);
  rejects("外部非法忙碌仍须校验", RangeError, w,
    [r("08:00", "07:00")]);
  rejects("负阈值", RangeError, w, [], min(-1));
  rejects("小数阈值", RangeError, w, [], min(1.5));
  rejects("NaN阈值", RangeError, w, [], min(NaN));
  rejects("无限阈值", RangeError, w, [], min(Infinity));
  rejects("字符串阈值", TypeError, w, [], min("30"));
  rejects("空选项对象类型错误", TypeError, w, [], null);

  console.log(`总计 ${passed + failed}，通过 ${passed}，失败 ${failed}`);
  if (failed) throw Error("存在未通过用例");
})();
