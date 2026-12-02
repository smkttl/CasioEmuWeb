#include "CPU.hpp"
#include "Chipset.hpp"
#include "Emulator.hpp"
#include "MMU.hpp"
#include <algorithm>

namespace casioemu {
void CPU::DebugStopAt(DebugStopReason reason) {
    debug_stop.reason = reason;
    debug_stop.program_counter = (reg_csr.raw << 16) | reg_pc.raw;
    debug_stop.instruction_count = debug_instructions;
    debug_mode = DebugStopReason::None;
    emulator.SetPaused(true);
}
bool CPU::DebugBeforeInstruction() {
    debug_active_instruction = false;
    if (debug_stop.stopped()) return false;
    const uint32_t pc = (reg_csr.raw << 16) | reg_pc.raw;
    auto it = debug_execution_breakpoints.find(pc);
    if (!debug_skip_execution && it != debug_execution_breakpoints.end() &&
        it->second.enabled && ++it->second.hit_count > it->second.skip_count) {
        DebugStopAt(DebugStopReason::ExecutionBreakpoint);
        return false;
    }
    debug_skip_execution = false;
    debug_active_instruction = true;
    return true;
}
void CPU::DebugAfterInstruction() {
    debug_active_instruction = false;
    ++debug_instructions;
    if (debug_stop.stopped()) {
        debug_stop.program_counter = (reg_csr.raw << 16) | reg_pc.raw;
        debug_stop.instruction_count = debug_instructions;
        return;
    }
    const uint32_t pc = (reg_csr.raw << 16) | reg_pc.raw;
    if (debug_mode == DebugStopReason::Step ||
        (debug_mode == DebugStopReason::RunToAddress && pc == debug_target) ||
        ((debug_mode == DebugStopReason::StepOver || debug_mode == DebugStopReason::StepOut) &&
         pc == debug_target && reg_sp.raw == debug_sp && GetExceptionLevel() == debug_level))
        DebugStopAt(debug_mode);
}
void CPU::DebugMemoryAccess(uint32_t address, uint8_t value, bool write) {
    if (!debug_active_instruction || debug_stop.stopped()) return;
    for (auto& bp : debug_memory_breakpoints) {
        if (!bp.enabled || bp.address != address || bp.write != write ||
            (bp.compare_data && (value & bp.mask) != (bp.data & bp.mask))) continue;
        if (++bp.hit_count <= bp.skip_count || !bp.break_when_hit) continue;
        // Delay pausing until the instruction (including its writes) completes.
        debug_stop.reason = DebugStopReason::MemoryBreakpoint;
        debug_stop.memory_address = address;
        debug_stop.memory_value = value;
        debug_stop.memory_write = write;
        debug_mode = DebugStopReason::None;
        break;
    }
}
void CPU::CancelDebugRun() {
    debug_stop = {};
    debug_mode = DebugStopReason::None;
    debug_active_instruction = debug_skip_execution = false;
}
void CPU::RequestContinue() {
    const bool skip = debug_stop.reason == DebugStopReason::ExecutionBreakpoint;
    CancelDebugRun();
    debug_skip_execution = skip;
}
void CPU::RequestStepInto() {
    CancelDebugRun();
    debug_skip_execution = true;
    debug_mode = DebugStopReason::Step;
}
void CPU::RequestStepOver() {
    RequestStepInto();
    uint16_t pc = reg_pc.raw;
    const uint32_t segment = reg_csr.raw << 16;
    for (unsigned prefixes = 0; prefixes < 64; ++prefixes) {
        const auto* op = opcode_dispatch[emulator.chipset.mmu.ReadCode(segment | pc)];
        if (!op) return;
        pc = static_cast<uint16_t>(pc + ((op->hint & H_TI) ? 4 : 2));
        if (op->hint & H_DS) continue;
        if (op->handler_function == &CPU::OP_BL) {
            debug_mode = DebugStopReason::StepOver;
            debug_target = segment | pc;
            debug_sp = reg_sp.raw;
            debug_level = GetExceptionLevel();
        }
        return;
    }
}
bool CPU::RequestStepOut() {
#ifdef DBG
    auto frames = stack.get_const();
    if (frames->empty()) return false;
    const auto frame = frames->back();
    RequestStepInto();
    debug_mode = DebugStopReason::StepOut;
    debug_target = frame.lr_pushed ? frame.lr : ((reg_lcsr.raw << 16) | reg_lr.raw);
    debug_sp = frame.sp;
    debug_level = GetExceptionLevel();
    return true;
#else
    return false;
#endif
}
void CPU::RequestRunToAddress(uint32_t address) {
    RequestStepInto();
    debug_mode = DebugStopReason::RunToAddress;
    debug_target = address;
}
bool CPU::ConfigureExecutionBreakpoint(const ExecutionBreakpoint& bp) {
    if (bp.address > 0xfffff || (bp.address & 1)) return false;
    debug_execution_breakpoints[bp.address] = bp;
    return true;
}
void CPU::RemoveExecutionBreakpoint(uint32_t address) { debug_execution_breakpoints.erase(address); }
std::vector<ExecutionBreakpoint> CPU::ExecutionBreakpointDetails() const {
    std::vector<ExecutionBreakpoint> result;
    for (const auto& [address, bp] : debug_execution_breakpoints) result.push_back(bp);
    return result;
}
bool CPU::AddMemoryBreakpoint(const MemoryBreakpoint& bp) {
    if (bp.address > 0xffffff) return false;
    for (auto& old : debug_memory_breakpoints) {
        if (old.address == bp.address && old.write == bp.write) { old = bp; return true; }
    }
    debug_memory_breakpoints.push_back(bp);
    return true;
}
bool CPU::RemoveMemoryBreakpoint(uint32_t address, bool write) {
    auto size = debug_memory_breakpoints.size();
    std::erase_if(debug_memory_breakpoints, [&](const auto& bp) { return bp.address == address && bp.write == write; });
    return size != debug_memory_breakpoints.size();
}
} // namespace casioemu
