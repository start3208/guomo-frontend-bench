'use strict';
const {mkdirSync} = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const dir = path.join(__dirname, 'videos');
mkdirSync(dir, {recursive:true});
execFileSync('ffmpeg', ['-v','error','-y','-f','lavfi','-i','testsrc2=size=640x360:rate=30',
  '-t','12','-c:v','libx264','-preset','veryfast','-crf','25','-pix_fmt','yuv420p',path.join(dir,'demo.mp4')], {stdio:'inherit'});
console.log('已生成 samples/videos/demo.mp4');
