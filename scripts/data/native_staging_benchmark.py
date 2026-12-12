"""Measure fresh, disjoint production locator groups in a single staging build."""

from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import resource
import sys
import threading
import time


class NativeStagingBenchmark:
    def __init__(self, client, job):
        self.client = client
        self.job = job
        self.lock = threading.Lock()
        self.responses = {key: 0 for key in ('attempts', 'retries', 'throttles', 'serverErrors', 'networkErrors')}
        self.groups = []
        self.suspended = False

    def __enter__(self):
        self.fast = ThreadPoolExecutor(max_workers=16)
        self.client.meta.events.register('needs-retry.s3', self.observe_response)
        return self

    def observe_response(self, response=None, caught_exception=None, attempts=1, **kwargs):
        status = response[0].status_code if response else 0
        code = response[1].get('Error', {}).get('Code') if response and isinstance(response[1], dict) else None
        with self.lock:
            self.responses['attempts'] += 1
            self.responses['retries'] += int(attempts > 1)
            self.responses['throttles'] += int(status == 429 or code in {'SlowDown', 'Throttling', 'ThrottlingException'})
            self.responses['serverErrors'] += int(status >= 500)
            self.responses['networkErrors'] += int(caught_exception is not None)
            if self.responses['throttles'] or self.responses['serverErrors'] or self.responses['networkErrors']:
                self.suspended = True

    @staticmethod
    def throttled_usec():
        try:
            fields = dict(line.split() for line in Path('/sys/fs/cgroup/cpu.stat').read_text().splitlines())
            return int(fields['throttled_usec'])
        except (OSError, KeyError, ValueError):
            return None

    def read_group(self, default_pool, func, group):
        # All samples are full new 64-TIFF checkpoints. Balance early/late work with ABBA.
        if len(group) != 64 or len(self.groups) >= 16 or self.suspended:
            return default_pool.map(func, group)
        mode = (8, 16, 16, 8)[len(self.groups) % 4]
        start = time.monotonic()
        cpu = time.process_time()
        throttle = self.throttled_usec()
        before = self.responses.copy()
        values = list((self.fast if mode == 16 else default_pool).map(func, group))
        elapsed = time.monotonic() - start
        cpu_used = time.process_time() - cpu
        end = self.throttled_usec()
        throttled = None if throttle is None or end is None else max(0, end - throttle)
        rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss * (1 if sys.platform == 'darwin' else 1024)
        self.groups.append({'threads': mode, 'tiffs': len(group), 'validLocators': sum(v[1] is not None for v in values),
                            'wallSeconds': round(elapsed, 4), 'cpuSeconds': round(cpu_used, 4), 'throttledUsec': throttled,
                            'maxRssBytes': rss, 'responses': {k: v - before[k] for k, v in self.responses.items()}})
        if cpu_used >= 3.6 * elapsed or (throttled is not None and throttled > 0) or rss >= 4 * 1024 ** 3:
            self.suspended = True
        return values

    def __exit__(self, exc_type, exc_value, traceback):
        self.fast.shutdown(wait=True)
        self.client.meta.events.unregister('needs-retry.s3', self.observe_response)
        print('NATIVE_CONCURRENCY_TRIAL ' + json.dumps({
            'source': self.job['source'], 'snapshot': self.job['snapshot'], 'first': self.job['first'], 'stop': self.job['stop'],
            'completedNormally': exc_type is None, 'suspended': self.suspended, 'responses': self.responses, 'groups': self.groups,
        }, separators=(',', ':')), flush=True)
