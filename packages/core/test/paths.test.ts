import { describe, expect, it } from 'vitest';
import { isInsideRoots } from '../src/paths.ts';

describe('isInsideRoots — win32', () => {
  const roots = ['C:\\work'];
  it('принимает сам корень и вложенные пути', () => {
    expect(isInsideRoots('C:\\work', roots, 'win32')).toBe(true);
    expect(isInsideRoots('C:\\work\\crew-sandbox', roots, 'win32')).toBe(true);
    expect(isInsideRoots('C:\\work\\a\\b\\c.ts', roots, 'win32')).toBe(true);
  });
  it('не зависит от регистра и вида слэшей', () => {
    expect(isInsideRoots('c:/Work/Crew-Sandbox', roots, 'win32')).toBe(true);
  });
  it('отбрасывает выход через ..', () => {
    expect(isInsideRoots('C:\\work\\..\\secret', roots, 'win32')).toBe(false);
    expect(isInsideRoots('C:\\work\\a\\..\\..\\Windows', roots, 'win32')).toBe(false);
  });
  it('ловит префиксный трюк', () => {
    expect(isInsideRoots('C:\\work2\\x', roots, 'win32')).toBe(false);
    expect(isInsideRoots('C:\\work-evil', roots, 'win32')).toBe(false);
  });
  it('другой диск и относительные пути — нельзя', () => {
    expect(isInsideRoots('D:\\work\\x', roots, 'win32')).toBe(false);
    expect(isInsideRoots('projects\\x', roots, 'win32')).toBe(false);
    expect(isInsideRoots('C:\\work\\x', ['projects'], 'win32')).toBe(false);
  });
});

describe('isInsideRoots — posix', () => {
  const roots = ['/home/crew/kityz', '/home/crew/worktrees'];
  it('принимает вложенные пути любого из корней', () => {
    expect(isInsideRoots('/home/crew/kityz/src', roots, 'posix')).toBe(true);
    expect(isInsideRoots('/home/crew/worktrees/job-1', roots, 'posix')).toBe(true);
  });
  it('регистр важен, .. и соседние каталоги — нельзя', () => {
    expect(isInsideRoots('/home/crew/Kityz', roots, 'posix')).toBe(false);
    expect(isInsideRoots('/home/crew/kityz/../.ssh', roots, 'posix')).toBe(false);
    expect(isInsideRoots('/home/crew/kityz-old', roots, 'posix')).toBe(false);
  });
  it('пустой белый список ничего не разрешает', () => {
    expect(isInsideRoots('/home/crew/kityz', [], 'posix')).toBe(false);
  });
});
