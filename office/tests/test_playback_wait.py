import runpy
import unittest
from pathlib import Path
from unittest.mock import Mock


Playback = runpy.run_path(str(Path(__file__).resolve().parents[1] / 'dist' / 'mumu-worker.py'))['BattlePlayback']


class PlaybackWaitTests(unittest.TestCase):
    def test_new_challenge_requires_its_own_frames(self):
        report, guard, stop = Mock(), Mock(), Mock()
        stop.is_set.return_value = False
        playback = Playback(Mock(), stop, report, lambda: guard)
        job = Mock(done=False)
        guard.poll.side_effect = ['switched', 'double', RuntimeError('missing frame')]
        def finish_job(*_):
            job.done = True
        stop.wait.side_effect = finish_job
        with playback.challenge():
            playback.wait(job)
            self.assertEqual(playback.state, 'pending')
            job.done, playback.next_check = False, 0
            playback.wait(job)
            self.assertEqual(playback.state, 'verified')
        job.done = False
        with playback.challenge():
            playback.wait(job)
            self.assertEqual(playback.state, 'pending')
        self.assertEqual([c.kwargs['battleSpeed']['state'] for c in report.call_args_list],
                         ['pending', 'verified', 'pending'])
        self.assertIs(playback.wait(job), job.wait.return_value)
        self.assertEqual(guard.poll.call_count, 3)
