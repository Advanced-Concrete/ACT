  function getActiveSession() {
    const role =
      (typeof getActiveUserEffectiveRole === 'function' && getActiveUserEffectiveRole()) ||
      (typeof currentRole !== 'undefined' && currentRole) ||
      window.currentRole ||
      '';

    let empId =
      (typeof activeCrewEmployeeId !== 'undefined' && activeCrewEmployeeId) ||
      (typeof currentEmployeeId !== 'undefined' && currentEmployeeId) ||
      (typeof currentUserId !== 'undefined' && currentUserId) ||
      window.currentEmployeeId ||
      null;

    if (!empId && String(role).toLowerCase() === 'admin') {
      empId = 'ADMIN';
    }

    const emps =
      typeof state !== 'undefined' && Array.isArray(state.employees)
        ? state.employees
        : [];
    const empObj = emps.find((e) => String(e.id) === String(empId)) || null;
    const displayName = empObj
      ? empObj.full_name
      : String(empId || '').toLowerCase() === 'admin'
      ? 'Administrator'
      : 'User';

    return {
      role: String(role || '').toLowerCase(),
      isAdmin: String(role || '').toLowerCase() === 'admin',
      employeeId: empId ? String(empId) : null,
      displayName
    };
  }
