'use client';

import { useEffect, useRef, type RefObject } from 'react';
import type { AssistantStatus, ConnectionStatus } from '../types';

interface VisualizerProps {
  // Refs, so the animation loop reads the latest state without restarting.
  statusRef: RefObject<AssistantStatus>;
  connectionRef: RefObject<ConnectionStatus>;
  recordingRef: RefObject<boolean>;
  getAnalyserData: () => Uint8Array | null;
}

/** The animated orb that shows what the assistant is doing. */
export function Visualizer({ statusRef, connectionRef, recordingRef, getAnalyserData }: VisualizerProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const animationRef = useRef<number | null>(null);

  // Dynamic Canvas Waveform Visualizer
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    
    const handleResize = () => {
      if (canvas && canvas.parentElement) {
        canvas.width = canvas.parentElement.clientWidth || 400;
        canvas.height = 140;
      }
    };
    window.addEventListener('resize', handleResize);
    handleResize();
    
    let phase = 0;
    
    const drawWavyCircle = (
      context: CanvasRenderingContext2D,
      cx: number,
      cy: number,
      radius: number,
      noiseAmplitude: number,
      noiseFrequency: number,
      noisePhase: number,
      color: string,
      audioData: Uint8Array | null,
      isFilled = true
    ) => {
      context.beginPath();
      const numPoints = 80;
      for (let i = 0; i <= numPoints; i++) {
        const angle = (i / numPoints) * Math.PI * 2;
        
        let freqFactor = 0;
        if (audioData && audioData.length > 0) {
          const bin = Math.floor((Math.abs(Math.sin(angle * 3)) * audioData.length) / 2) % audioData.length;
          freqFactor = audioData[bin] / 255;
        }
        
        const noise = Math.sin(angle * noiseFrequency + noisePhase) * noiseAmplitude * (0.2 + 0.8 * freqFactor);
        const currentR = Math.max(5, radius + noise);
        const x = cx + Math.cos(angle) * currentR;
        const y = cy + Math.sin(angle) * currentR;
        
        if (i === 0) {
          context.moveTo(x, y);
        } else {
          context.lineTo(x, y);
        }
      }
      context.closePath();
      if (isFilled) {
        context.fillStyle = color;
        context.fill();
      } else {
        context.strokeStyle = color;
        context.lineWidth = 1.5;
        context.stroke();
      }
    };
    
    const render = () => {
      if (!ctx || !canvas) return;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      
      const width = canvas.width;
      const height = canvas.height;
      const centerX = width / 2;
      const centerY = height / 2;
      
      const currentAssistantStatus = statusRef.current;
      const currentConnectionStatus = connectionRef.current;
      const currentlyRecording = recordingRef.current;

      // State A: AI is Speaking -> draw reactive fluid orb
      if (currentAssistantStatus === 'speaking') {
        const audioData = getAnalyserData();
        let volume = 0;
        if (audioData && audioData.length > 0) {
          let sum = 0;
          for (let i = 0; i < audioData.length; i++) {
            sum += audioData[i];
          }
          volume = sum / audioData.length;
        }
        
        const baseRadius = 35;
        const volumeBoost = (volume / 255) * 20;
        const pulse = 1 + Math.sin(phase * 1.5) * 0.04;
        const r = (baseRadius + volumeBoost) * pulse;
        
        ctx.shadowBlur = 0;
        
        // Layer 1: Outer faint wavy ring
        drawWavyCircle(ctx, centerX, centerY, r * 1.35, 12, 5, phase * 0.8, 'rgba(255, 255, 255, 0.08)', audioData, false);
        
        // Layer 2: Middle overlapping semi-transparent fluid shapes
        drawWavyCircle(ctx, centerX, centerY, r * 1.2, 8, 4, -phase * 1.2, 'rgba(115, 115, 115, 0.12)', audioData, true);
        drawWavyCircle(ctx, centerX, centerY, r * 1.05, 6, 6, phase * 1.4, 'rgba(255, 255, 255, 0.08)', audioData, true);
        
        // Layer 3: Solid Core glowing Orb
        const grad = ctx.createRadialGradient(centerX, centerY, 0, centerX, centerY, r * 0.85);
        grad.addColorStop(0, '#ffffff');
        grad.addColorStop(0.7, '#d4d4d4');
        grad.addColorStop(1, '#737373');
        
        ctx.shadowBlur = 25;
        ctx.shadowColor = 'rgba(255, 255, 255, 0.45)';
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.arc(centerX, centerY, r * 0.85, 0, Math.PI * 2);
        ctx.fill();
      }
      // State B: Listening -> Draw active white pulsing orb + expanding rings
      else if (currentAssistantStatus === 'listening' || (currentlyRecording && currentAssistantStatus !== 'thinking')) {
        const r = 35 + Math.sin(phase * 2.5) * 2;
        
        ctx.shadowBlur = 0;
        const numRings = 2;
        for (let i = 0; i < numRings; i++) {
          const ringProgress = ((phase * 0.08 + i * 0.5) % 1.0);
          const ringRadius = r + ringProgress * 45;
          const ringOpacity = (1 - ringProgress) * 0.35;
          ctx.strokeStyle = `rgba(255, 255, 255, ${ringOpacity})`;
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          ctx.arc(centerX, centerY, ringRadius, 0, Math.PI * 2);
          ctx.stroke();
        }
        
        const grad = ctx.createRadialGradient(centerX, centerY, 0, centerX, centerY, r);
        grad.addColorStop(0, '#ffffff');
        grad.addColorStop(1, '#a3a3a3');
        
        ctx.shadowBlur = 15;
        ctx.shadowColor = 'rgba(255, 255, 255, 0.3)';
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.arc(centerX, centerY, r, 0, Math.PI * 2);
        ctx.fill();
      }
      // State C: Thinking -> Loading/processing rotating circle loader
      else if (currentAssistantStatus === 'thinking') {
        const r = 33 + Math.sin(phase * 1.5) * 1.2;
        
        const grad = ctx.createRadialGradient(centerX, centerY, 0, centerX, centerY, r);
        grad.addColorStop(0, '#e5e5e5');
        grad.addColorStop(1, '#737373');
        
        ctx.shadowBlur = 12;
        ctx.shadowColor = 'rgba(255, 255, 255, 0.2)';
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.arc(centerX, centerY, r, 0, Math.PI * 2);
        ctx.fill();
        
        ctx.shadowBlur = 0;
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.05)';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(centerX, centerY, r + 10, 0, Math.PI * 2);
        ctx.stroke();
        
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.5)';
        ctx.lineWidth = 2.5;
        ctx.beginPath();
        ctx.arc(centerX, centerY, r + 10, phase * 0.8, phase * 0.8 + Math.PI * 0.6);
        ctx.stroke();
      }
      // State D: Connected but Idle -> calm, slow breathing gray orb + subtle background wave
      else if (currentConnectionStatus === 'connected') {
        const r = 32 + Math.sin(phase * 0.6) * 1.5;
        
        ctx.shadowBlur = 0;
        ctx.strokeStyle = 'rgba(115, 115, 115, 0.15)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        for (let x = 0; x < width; x += 5) {
          const y = centerY + Math.sin(x * 0.01 + phase * 0.4) * 4;
          if (x === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.stroke();
        
        const grad = ctx.createRadialGradient(centerX, centerY, 0, centerX, centerY, r);
        grad.addColorStop(0, '#a3a3a3');
        grad.addColorStop(1, '#404040');
        
        ctx.shadowBlur = 8;
        ctx.shadowColor = 'rgba(255, 255, 255, 0.08)';
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.arc(centerX, centerY, r, 0, Math.PI * 2);
        ctx.fill();
      }
      // State E: Disconnected -> static faint dashed line + dark orb
      else {
        const r = 30;
        ctx.shadowBlur = 0;
        
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.05)';
        ctx.lineWidth = 1;
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.moveTo(0, centerY);
        ctx.lineTo(centerX - r - 10, centerY);
        ctx.moveTo(centerX + r + 10, centerY);
        ctx.lineTo(width, centerY);
        ctx.stroke();
        ctx.setLineDash([]);
        
        ctx.fillStyle = '#171717';
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.05)';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.arc(centerX, centerY, r, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
      
      phase += 0.04;
      animationRef.current = requestAnimationFrame(render);
    };
    
    render();
    
    return () => {
      window.removeEventListener('resize', handleResize);
      if (animationRef.current) cancelAnimationFrame(animationRef.current);
    };
  }, [statusRef, connectionRef, recordingRef, getAnalyserData]);

  return <canvas ref={canvasRef} aria-hidden="true" className="w-full h-[140px] block" />;
}
