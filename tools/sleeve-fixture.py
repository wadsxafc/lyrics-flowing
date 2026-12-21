"""Original illustrated cover and chamber-electronic timing score; no external media."""
from math import exp, pi
from pathlib import Path
import sys, wave
import numpy as np
from PIL import Image, ImageDraw, ImageFilter
dest=Path(sys.argv[1]);dest.mkdir(parents=True,exist_ok=True)
W,H=660,600
rng=np.random.default_rng(721851)
y,x=np.mgrid[0:H,0:W]
u=np.clip(y/420,0,1)
rgb=np.array([26,57,58])[None,None,:]*(1-u[...,None])+np.array([172,125,100])[None,None,:]*u[...,None]
rgb+=rng.normal(0,1.5,(H,W,1))
cover=Image.fromarray(np.uint8(np.clip(rgb,0,255)),'RGB')
d=ImageDraw.Draw(cover)
d.ellipse((268,107,491,330),fill=(221,192,142))
d.polygon([(-20,375),(102,324),(183,342),(289,299),(413,329),(537,275),(680,317),(680,610),(-20,610)],fill='#5c6f68')
d.polygon([(-20,397),(85,359),(175,377),(249,404),(366,331),(464,377),(568,324),(680,375),(680,610),(-20,610)],fill='#2e4443')
d.polygon([(-20,408),(123,382),(244,423),(337,405),(460,428),(580,391),(680,420),(680,610),(-20,610)],fill='#1e3031')
for i in range(39):
    Y=420+i*4
    X=int(rng.uniform(8,462));width=int(rng.uniform(25,172))
    glow=(94+i%4*9,105+i%6*6,97+i%4*8) if i%6 else (167,135,108)
    d.line([(X,Y),(X+width//3,Y-1),(X+width,Y)],fill=glow,width=1)
d.line([(404,349),(404,413)],fill='#c99d74',width=2)
d.ellipse((398,342,409,353),fill='#eac39b')
d.line([(1,1),(660,1),(660,599),(1,599),(1,1)],width=11,fill='#273e3b')
d.line([(13,13),(647,13),(647,586),(13,586),(13,13)],width=1,fill='#949685')
cover.save(dest/'low-shore.png',optimize=True)
rate=48000;beat=60/76;length=16*beat
mix=np.zeros((round(length*rate),2))
def tone(start, midi, gain, attack=.02, release=.62, pan=0., shape='pluck'):
    i=round(start*rate);n=min(len(mix)-i,round(release*4*rate))
    if n<=0:return
    t=np.arange(n)/rate;f=440*2**((midi-69)/12)
    env=np.minimum(1,t/attack)**1.5*np.exp(-t/release)
    if shape=='pad':
        env=np.minimum(1,t/(attack*2))*np.exp(-t/release)
        wave1=np.sin(2*pi*f*t)+.18*np.sin(2*pi*f*2.006*t)+.08*np.sin(2*pi*f*3.001*t)
    else:
        wave1=np.sin(2*pi*f*t)+.37*np.sin(2*pi*f*2.003*t)*np.exp(-4*t)+.18*np.sin(2*pi*f*3.008*t)*np.exp(-7*t)
    signal=gain*env*wave1
    mix[i:i+n,0]+=signal*np.sqrt(.5-pan*.35);mix[i:i+n,1]+=signal*np.sqrt(.5+pan*.35)
chords=[[38,50,53,57,64],[41,48,53,57,64],[43,50,55,59,64],[38,50,57,62,64]]
melody=[[69,72,74,76,74,72],[69,72,77,76,72,69,67,69,64],[67,69,71,72,74,76],[74,72,69,67,69,64,62,64,62]]
for bar,(chord,notes) in enumerate(zip(chords,melody)):
    start=bar*4*beat
    for j,n in enumerate(chord):tone(start+.023*j,n,.036 if j else .078,.13,1.1,(j-2)*.21,'pad')
    for j,n in enumerate(notes):
        when=start+.044+j*(4*beat-.15)/len(notes)
        tone(when,n,.078*(.84+(j*17%5)*.045),.014,.32,(-1)**j*.23)
        tone(when+.15,n,.017,.016,.38,(-1)**(j+1)*.68)
    for j in [0,2,3]:
        st=round((start+j*beat)*rate);t=np.arange(int(.085*rate))/rate
        w=rng.normal(0,1,len(t));w=(w-np.roll(w,1))*.011*np.minimum(t*350,1)*np.exp(-t*53)
        mix[st:st+len(t),:]+=w[:,None]
mix*=np.minimum(1,np.arange(len(mix))/rate/.035)[:,None]
mix*=np.minimum(1,np.arange(len(mix))[::-1]/rate/.44)[:,None]
mix=np.int16(np.clip(mix*.88,-1,1)*32767)
with wave.open(str(dest/'low-shore-score.wav'),'wb') as w:
    w.setnchannels(2);w.setsampwidth(2);w.setframerate(rate);w.writeframes(mix.tobytes())
