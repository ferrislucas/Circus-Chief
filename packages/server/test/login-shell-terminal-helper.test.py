"""Tests for the terminal probe's process inspection without starting a probe."""
import ast
import builtins
import pathlib
import types
import unittest
from unittest.mock import mock_open, patch

source = pathlib.Path(__file__).with_name('login-shell-terminal.py').read_text()
function = next(node for node in ast.parse(source).body if isinstance(node, ast.FunctionDef) and node.name == 'process_state')
namespace = {'os': __import__('os'), 'sys': types.SimpleNamespace(platform='linux')}
exec(compile(ast.Module(body=[function], type_ignores=[]), __file__, 'exec'), namespace)
process_state = namespace['process_state']


@patch.object(namespace['os'].path, 'exists', return_value=True)
@patch.object(namespace['os'], 'kill')
class ProcessStateTests(unittest.TestCase):
    def test_linux_live_and_parenthesized_name(self, _kill, _exists):
        with patch.object(builtins, 'open', mock_open(read_data='123 (worker (some name)) S 1 2')):
            self.assertEqual(process_state(123), 'S')

    def test_linux_zombie(self, _kill, _exists):
        with patch.object(builtins, 'open', mock_open(read_data='123 (worker) Z 1 2')):
            self.assertIsNone(process_state(123))

    def test_absent_or_disappeared_during_inspection(self, kill, _exists):
        with patch.object(builtins, 'open', side_effect=FileNotFoundError):
            self.assertIsNone(process_state(123))
        kill.side_effect = ProcessLookupError
        self.assertIsNone(process_state(123))

    def test_non_linux_live_and_absent(self, _kill, _exists):
        with patch.object(namespace['sys'], 'platform', 'darwin'):
            with patch.object(namespace['os'], 'kill') as kill:
                self.assertEqual(process_state(123), 'present')
                kill.assert_called_once_with(123, 0)
            with patch.object(namespace['os'], 'kill', side_effect=ProcessLookupError):
                self.assertIsNone(process_state(123))


if __name__ == '__main__':
    unittest.main()
