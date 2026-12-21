//! Bound driver helpers to a single Windows test or benchmark invocation.
//! The host joins before any device probing, so even short runs are covered.

use std::os::windows::io::{FromRawHandle, IntoRawHandle, OwnedHandle};
use windows::Win32::System::{
    JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
        SetInformationJobObject,
    },
    Threading::GetCurrentProcess,
};

pub(super) fn isolate() -> windows::core::Result<()> {
    let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    // SAFETY: the unnamed job has a single non-inheritable handle. The limit
    // buffer lives through the call and matches the requested information class.
    unsafe {
        let job = CreateJobObjectW(None, None)?;
        let owner = OwnedHandle::from_raw_handle(job.0);
        SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            (&raw const limits).cast(),
            size_of_val(&limits) as u32,
        )?;
        AssignProcessToJobObject(job, GetCurrentProcess())?;
        // Closing the handle would also terminate this host. Let Windows close
        // it on process exit, including a timeout or an abnormal termination.
        let _ = owner.into_raw_handle();
    }
    Ok(())
}
