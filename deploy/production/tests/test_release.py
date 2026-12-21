"""Run real orchestration against fake executables; never use network, PM2 or sudo."""
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / 'release.sh'
OLD = 'a' * 40
NEW = 'b' * 40
DISPATCH = '''#!/usr/bin/env python3
import os, sys
from pathlib import Path
name=Path(sys.argv[0]).name
args=sys.argv[1:]
root=Path(os.environ['FIXTURE'])
mode=os.environ.get('FAIL_MODE','')
with (root/'commands').open('a') as out: out.write(name+' '+ ' '.join(args)+'\\n')
if name=='flock' and mode=='locked': sys.exit(1)
if name=='systemctl' and mode=='pm2down': sys.exit(3)
if name=='pm2' and args[0]=='describe': sys.exit(0 if os.environ['STANDBY'] and args[1]=='crm-production-green' else 1)
if name=='npm' and mode=='install': sys.exit(1)
if name=='node' and args[0].endswith('health.mjs'):
    countfile=root/'health-count'
    count=int(countfile.read_text())+1 if countfile.exists() else 1
    countfile.write_text(str(count))
    live=args[1].endswith(':3101')
    if live and mode=='livedown' or not live and mode=='candidate': sys.exit(1)
    if live and mode=='livelost' and 'npm ci' in (root/'commands').read_text(): sys.exit(1)
    if mode=='health' or (mode=='monitor' and count>1): sys.exit(1)
if name=='curl' and '-D' in args:
    # Visitors get the live version until the switch; "elsewhere": an
    # interrupted release left them on the slot the active file calls standby.
    switched=(root/'switches').read_text().split()[-2] if (root/'switches').exists() else os.environ['LIVE_SHA']
    if mode=='elsewhere': switched='c'*40
    Path(args[args.index('-D')+1]).write_text('HTTP/1.1 200 OK\\r\\nX-Release-SHA: '+switched+'\\r\\n')
if name=='sudo':
    with (root/'switches').open('a') as out: out.write(' '.join(args[1:])+'\\n')
'''

class ReleaseTests(unittest.TestCase):
    def scenario(self, mode='', rollback=False, first=False, standby=False):
        directory=tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        root=Path(directory.name)
        base=root/'production'; base.mkdir()
        for sha in [OLD,NEW]:
            release=base/'releases'/sha
            (release/'client/dist/assets').mkdir(parents=True)
            (release/'client/dist/index.html').write_text('fixture')
            (release/'client/dist/assets/test.js').write_text('fixture')
            (release/'RELEASE_SHA').write_text(sha)
        if not first: (base/'active').write_text(f'blue {OLD}\n')
        (base/'origin').write_text('https://fixture.invalid')
        if rollback: (base/'previous').write_text(f'green {NEW}\n')
        bindir=root/'bin'; bindir.mkdir()
        for command in ['flock','npm','pm2','node','sudo','curl','sleep','systemctl']:
            file=bindir/command; file.write_text(DISPATCH); file.chmod(0o755)
        env={**os.environ,'PATH':str(bindir)+os.pathsep+os.environ['PATH'],
             'HD_CRM_ROOT':str(root),'FIXTURE':str(root),'FAIL_MODE':mode,'LIVE_SHA':OLD,'STANDBY':'yes' if standby else ''}
        result=subprocess.run(['bash',str(SCRIPT),'rollback' if rollback else 'deploy','production',NEW],
                              env=env,capture_output=True,text=True,timeout=20)
        switches=(root/'switches').read_text() if (root/'switches').exists() else ''
        return result, base, switches

    def test_success_keeps_previous(self):
        result,base,switches=self.scenario()
        self.assertEqual(result.returncode,0,result.stderr)
        self.assertEqual((base/'active').read_text(),f'green {NEW}\n')
        self.assertEqual((base/'previous').read_text(),f'blue {OLD}\n')
        self.assertEqual(switches,f'production {NEW} green\n')
    def test_failures_before_switch_leave_active(self):
        for mode in ['health','install','locked','pm2down']:
            result,base,switches=self.scenario(mode)
            self.assertNotEqual(result.returncode,0,mode)
            self.assertEqual((base/'active').read_text(),f'blue {OLD}\n')
            self.assertEqual(switches,'')
    def steps(self, base):
        return [line for line in (base.parent/'commands').read_text().splitlines()
                if line.startswith(('npm ci','pm2 ','sudo ')) and not line.startswith('pm2 describe')]
    def test_removes_the_earlier_standby_right_before_the_new_version_starts(self):
        result,base,switches=self.scenario(standby=True)
        self.assertEqual(result.returncode,0,result.stderr)
        self.assertIn('Removed the earlier standby crm-production-green',result.stdout)
        steps=self.steps(base)
        self.assertTrue(steps[0].startswith('npm ci'))
        self.assertEqual(steps[1:],['pm2 stop crm-production-green','pm2 delete crm-production-green','pm2 save',
                                    'pm2 start deploy/production/ecosystem.config.cjs',
                                    f'sudo /usr/local/sbin/hd-crm-switch production {NEW} green','pm2 save'])
        self.assertEqual((base/'active').read_text(),f'green {NEW}\n')
        self.assertEqual((base/'previous').read_text(),f'blue {OLD}\n')
        self.assertTrue((base/'releases'/OLD/'RELEASE_SHA').exists())
    def test_keeps_the_standby_unless_the_live_version_is_healthy_and_serving(self):
        for mode in ['livedown','elsewhere','livelost']:
            result,base,switches=self.scenario(mode,standby=True)
            self.assertNotEqual(result.returncode,0,mode)
            self.assertIn('The standby crm-production-green is kept',result.stderr)
            # Refused before the install, or after it when the live version
            # stopped answering meanwhile; never a stop, a start or a switch.
            self.assertEqual([s.split(' --')[0] for s in self.steps(base)],['npm ci'] if mode=='livelost' else [],mode)
            self.assertEqual((base/'active').read_text(),f'blue {OLD}\n')
            self.assertEqual(switches,'')
    def test_a_failed_install_keeps_the_standby(self):
        result,base,switches=self.scenario('install',standby=True)
        self.assertNotEqual(result.returncode,0)
        self.assertNotIn('pm2 stop',(base.parent/'commands').read_text())
    def test_a_new_version_that_never_starts_leaves_the_live_one_serving(self):
        result,base,switches=self.scenario('candidate',standby=True)
        self.assertNotEqual(result.returncode,0)
        self.assertIn('traffic unchanged',result.stderr)
        self.assertEqual((base/'active').read_text(),f'blue {OLD}\n')
        self.assertEqual(switches,'')
        self.assertNotIn('crm-production-blue',(base.parent/'commands').read_text())
        self.assertNotIn('crm-production-jobs',(base.parent/'commands').read_text())
    def test_no_standby_nothing_to_remove(self):
        result,base,switches=self.scenario()
        self.assertEqual(result.returncode,0,result.stderr)
        self.assertNotIn('pm2 delete',(base.parent/'commands').read_text())
    def test_refuses_without_the_pm2_service(self):
        result,base,switches=self.scenario('pm2down')
        self.assertNotEqual(result.returncode,0)
        self.assertIn('is not running',result.stderr)
        commands=(base.parent/'commands').read_text()
        self.assertNotIn('pm2 start',commands)
        self.assertNotIn('npm ci',commands)
    def test_monitor_failure_rolls_back(self):
        result,base,switches=self.scenario('monitor')
        self.assertNotEqual(result.returncode,0)
        self.assertEqual((base/'active').read_text(),f'blue {OLD}\n')
        self.assertEqual(switches,f'production {NEW} green\nproduction {OLD} blue\n')
    def test_first_release_failure_returns_to_maintenance(self):
        result,base,switches=self.scenario('monitor',first=True)
        self.assertNotEqual(result.returncode,0)
        self.assertFalse((base/'active').exists())
        self.assertIn('production '+'0'*40+' blue\n',switches)
    def test_manual_rollback_uses_same_validation(self):
        result,base,switches=self.scenario(rollback=True)
        self.assertEqual(result.returncode,0,result.stderr)
        self.assertEqual((base/'active').read_text(),f'green {NEW}\n')
        self.assertEqual((base/'previous').read_text(),f'blue {OLD}\n')
